#!/usr/bin/env python3
"""One real Bili fold over Anthropic Messages streams: standalone sidecar route vs native host plugin.

A loopback provider stub answers ordinary turns with text and, on the trigger turn, issues exactly one
`compress` tool_use naming the tagged ref of the synthetic chapter it saw on the wire. Bili executes
the fold; the stub records every upstream body. After the run the script reads Bili's own session
rows (foldCount, blocks) and compares cacheable prefixes of the matched post-fold turns.

Synthetic only: fresh HOME, dead outbound proxy, fixture credentials, stub usage (never priced).

  run:     messages-session-fold.py run --arm plugin|standalone --session-header id|affinity|conflict|none \
               --host BIN --bili PKG --config JSON --plugin-dir DIR --out FILE.json
  compare: messages-session-fold.py compare A.json B.json
"""
import argparse, hashlib, http.server, json, os, pathlib, re, secrets, shutil, socket, subprocess, sys, tempfile, threading, time, urllib.request

P = pathlib.Path
NEEDLE = 'chapter-needle-5be1'
TRIGGER = 'fold-trigger-c0de'
TRUNCATE = 'truncate-probe-7e11'
SUMMARY = 'Fold fixture 9a3f. The chapter held numbered synthetic lines.'
SESSION = 'fixture-fold-session-fixed'
AFFINITY = 'fixture-fold-affinity'
IDENTITY = {'id': {'x-session-id': SESSION}, 'affinity': {'x-session-affinity': AFFINITY},
            'conflict': {'x-session-id': SESSION, 'x-session-affinity': AFFINITY}, 'none': {}}
CALLER_SCOPE = '4bc4225375004b0b779a820c24e3452a714cb86940ee61ae3b76182b97f25b1c'
TAG = re.compile(r'<acp\s+[^>]*>(m\d+)</acp>')
opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))


TIME_ATTR = re.compile(r' time=\\"[0-9: -]+\\"|\d{4}-\d\d-\d\d \d\d:\d\d:\d\d')


def canon(o): return json.dumps(o, sort_keys=True, ensure_ascii=False, separators=(',', ':'))
def h(o): return hashlib.sha256(canon(o).encode()).hexdigest()[:16]
def sha(p): return hashlib.sha256(P(p).read_bytes()).hexdigest()


def strip_cc(o):
    if isinstance(o, list): return [strip_cc(x) for x in o]
    if isinstance(o, dict): return {k: strip_cc(v) for k, v in o.items() if k != 'cache_control'}
    return o


def checkpoints(o, path=''):
    if isinstance(o, list): return [v for i, x in enumerate(o) for v in checkpoints(x, f'{path}/{i}')]
    if not isinstance(o, dict): return []
    return ([(path, o['cache_control'])] if 'cache_control' in o else []) + [v for k, x in o.items() for v in checkpoints(x, f'{path}/{k}')]


def text_of(m):
    c = m.get('content')
    if isinstance(c, str): return c
    return ''.join((p.get('text') or '') + (canon(p.get('content')) if p.get('type') == 'tool_result' else '') for p in c or [] if isinstance(p, dict))


def norm(o): return json.loads(TIME_ATTR.sub('', canon(o)))


SALT = re.compile(r'run-salt [0-9a-f]+\. ')


def usage_of(raw):
    """Provider-reported usage of one Messages reply (SSE or JSON), plus any tool call the model made."""
    u = {}
    text = raw.decode(errors='replace')
    if text.lstrip().startswith('{'):
        try: u.update(json.loads(text).get('usage') or {})
        except ValueError: pass
        return u
    for chunk in text.split('\n\n'):
        data = ''.join(l[5:].strip() for l in chunk.splitlines() if l.startswith('data:'))
        try: e = json.loads(data)
        except ValueError: continue
        if e.get('type') == 'message_start': u.update((e.get('message') or {}).get('usage') or {})
        if e.get('type') == 'message_delta': u.update({k: v for k, v in (e.get('usage') or {}).items() if v is not None})
        if e.get('type') == 'content_block_start' and (e.get('content_block') or {}).get('type') == 'tool_use': u['tool_use'] = e['content_block'].get('name')
    return u


def analyse(body):
    # A real-provider run salts each arm's system prompt so arms cannot share cache entries; hashes ignore the salt.
    body = json.loads(SALT.sub('', canon(body)))
    msgs = body.get('messages') or []
    # Anthropic caches tools, then system, then messages; a breakpoint at message k covers all of that through k.
    head = [strip_cc(body.get('tools')), strip_cc(body.get('system'))]
    bp = lambda k: {'msg': k, 'raw': h(head + [strip_cc(msgs[:k + 1])]), 'norm': h(norm(head + [strip_cc(msgs[:k + 1])]))}
    allt = canon(msgs)
    ck = checkpoints({'system': body.get('system'), 'tools': body.get('tools'), 'messages': msgs})
    msg_ck = [int(p.split('/')[2]) for p, _ in ck if p.startswith('/messages/')]
    return {'model': body.get('model'), 'n_messages': len(msgs), 'system': h(strip_cc(body.get('system'))), 'tools': h(strip_cc(body.get('tools'))),
            'tool_names': [t.get('name') for t in body.get('tools') or []], 'msg_hashes': [h(strip_cc(m)) for m in msgs],
            # Cross-run comparison ignores wall-clock stamps (ref-tag time attributes, block time windows).
            'msg_hashes_notime': [h(norm(strip_cc(m))) for m in msgs],
            'breakpoints': [bp(k) for k in msg_ck],
            'summary_msg': next((i for i, m in enumerate(msgs) if SUMMARY in canon(m)), None),
            'checkpoints': ck, 'last_msg_checkpoint': max(msg_ck) if msg_ck else None,
            'needle_present': NEEDLE in allt, 'summary_present': SUMMARY in allt, 'acp_marker_lines': allt.count('[ACP]'),
            'acp_tags': len(TAG.findall(allt)), 'compress_tool_result': any(p.get('type') == 'tool_result' and p.get('tool_use_id') == 'toolu_fx_compress'
                                                                          for m in msgs if isinstance(m.get('content'), list) for p in m['content'] if isinstance(p, dict)),
            'top_keys': sorted(body)}


def sse(events): return ''.join('event: %s\ndata: %s\n\n' % (e['type'], json.dumps(e)) for e in events).encode()


def provider(record, provider_key, real=None):
    state = {'issued': 0, 'n': 0}

    class H(http.server.BaseHTTPRequestHandler):
        def log_message(self, *x): pass

        def forward(self, raw, info):
            # Real-provider mode: the body Bili sent goes upstream unchanged; the reply and its usage come back as is.
            hdr = {'content-type': 'application/json', 'authorization': 'Bearer ' + real['token'], 'anthropic-version': self.headers.get('anthropic-version') or '2023-06-01'}
            if self.headers.get('anthropic-beta'): hdr['anthropic-beta'] = self.headers['anthropic-beta']
            req = urllib.request.Request(real['url'] + self.path, data=raw, method='POST', headers=hdr)
            try:
                with opener.open(req, timeout=300) as r: status, ctype, out = r.status, r.headers.get('content-type'), r.read()
            except urllib.error.HTTPError as e: status, ctype, out = e.code, e.headers.get('content-type'), e.read()
            info['reply'] = 'real'; info['real_status'] = status; info['usage'] = usage_of(out)
            if status != 200: info['real_error'] = out[:500].decode(errors='replace')
            self.send_response(status); self.send_header('content-type', ctype or 'text/event-stream'); self.send_header('content-length', str(len(out))); self.end_headers(); self.wfile.write(out)

        def do_POST(self):
            if self.headers.get('x-api-key') != provider_key and self.headers.get('Authorization') != 'Bearer ' + provider_key:
                self.send_error(401); return
            raw = self.rfile.read(int(self.headers.get('content-length') or 0))
            body = json.loads(raw or b'{}')
            state['n'] += 1; n = state['n']
            info = analyse(body)
            info.update({'i': n, 'path': self.path, 'headers': {k: self.headers.get(k) for k in ('anthropic-beta', 'x-session-id', 'x-session-affinity')}})
            if self.path.split('?')[0] != '/v1/messages':
                info['reply'] = '404'; record.append((info, body)); self.send_response(404); self.end_headers(); return
            msgs = body.get('messages') or []
            last = msgs[-1] if msgs else {}
            msg = {'id': 'msg_fx_%d' % n, 'type': 'message', 'role': 'assistant', 'model': body.get('model'), 'content': [], 'stop_reason': None, 'stop_sequence': None,
                   'usage': {'input_tokens': 300, 'cache_read_input_tokens': 0, 'cache_creation_input_tokens': 0, 'output_tokens': 0}}
            if last.get('role') == 'user' and TRUNCATE in text_of(last):
                # Provider dies mid-stream: no message_delta, no message_stop.
                info['reply'] = 'truncated'; record.append((info, body))
                out = sse([{'type': 'message_start', 'message': msg}, {'type': 'content_block_start', 'index': 0, 'content_block': {'type': 'text', 'text': ''}},
                           {'type': 'content_block_delta', 'index': 0, 'delta': {'type': 'text_delta', 'text': 'PARTIAL'}}])
                self.send_response(200); self.send_header('content-type', 'text/event-stream'); self.end_headers(); self.wfile.write(out); self.wfile.flush()
                self.close_connection = True; return
            if last.get('role') == 'user' and TRIGGER in text_of(last) and not info['compress_tool_result'] and state['issued'] == 0:
                ti = next((i for i, m in enumerate(msgs) if m.get('role') == 'user' and NEEDLE in text_of(m)), None)
                tags = [TAG.search(text_of(m)) for m in msgs[ti:ti + 2]] if ti is not None else []
                # Fold the chapter and the assistant reply that closes its turn, using the refs Bili put on the wire.
                ref, ref2 = (tags[0].group(1), tags[1].group(1)) if len(tags) == 2 and all(tags) else (None, None)
                if ref is None:
                    info['reply'] = 'no-tagged-chapter'; reply_text = 'FIXTURE_NO_REF'
                else:
                    state['issued'] += 1
                    args = {'content': f'{ref}\u2013{ref2} synthetic chapter\n{SUMMARY}'}
                    info['reply'] = 'compress'; info['compress_args'] = args
                    record.append((info, body))
                    ev = [{'type': 'message_start', 'message': msg},
                          {'type': 'content_block_start', 'index': 0, 'content_block': {'type': 'tool_use', 'id': 'toolu_fx_compress', 'name': 'compress', 'input': {}}},
                          {'type': 'content_block_delta', 'index': 0, 'delta': {'type': 'input_json_delta', 'partial_json': json.dumps(args)}},
                          {'type': 'content_block_stop', 'index': 0},
                          {'type': 'message_delta', 'delta': {'stop_reason': 'tool_use', 'stop_sequence': None}, 'usage': {'output_tokens': 20}}, {'type': 'message_stop'}]
                    out = sse(ev); self.send_response(200); self.send_header('content-type', 'text/event-stream'); self.send_header('content-length', str(len(out))); self.end_headers(); self.wfile.write(out); return
            elif real:
                record.append((info, body)); self.forward(raw, info); return
            else:
                reply_text = 'FOLD_DONE' if info['compress_tool_result'] and last.get('role') == 'user' and any(
                    isinstance(p, dict) and p.get('type') == 'tool_result' for p in (last.get('content') if isinstance(last.get('content'), list) else [])) else 'FIXTURE_OK'
                info['reply'] = reply_text
            record.append((info, body))
            ev = [{'type': 'message_start', 'message': msg}, {'type': 'content_block_start', 'index': 0, 'content_block': {'type': 'text', 'text': ''}},
                  {'type': 'content_block_delta', 'index': 0, 'delta': {'type': 'text_delta', 'text': reply_text}}, {'type': 'content_block_stop', 'index': 0},
                  {'type': 'message_delta', 'delta': {'stop_reason': 'end_turn', 'stop_sequence': None}, 'usage': {'output_tokens': 3}}, {'type': 'message_stop'}]
            out = sse(ev); self.send_response(200); self.send_header('content-type', 'text/event-stream'); self.send_header('content-length', str(len(out))); self.end_headers(); self.wfile.write(out)
    return H, state


def parse_client_sse(wire):
    text, tool_uses, stop = '', [], None
    for chunk in wire.split('\n\n'):
        data = [l[5:].strip() for l in chunk.splitlines() if l.startswith('data:')]
        if not data: continue
        try: e = json.loads(''.join(data))
        except ValueError: continue
        if e.get('type') == 'content_block_delta' and e['delta'].get('type') == 'text_delta': text += e['delta']['text']
        if e.get('type') == 'content_block_start' and e['content_block'].get('type') == 'tool_use': tool_uses.append(e['content_block'].get('name'))
        if e.get('type') == 'message_delta': stop = e['delta'].get('stop_reason')
    return text, tool_uses, stop


ENDPOINTS = {'messages': ('/bili/', '/v1/messages'), 'chat': ('/bili/', '/v1/chat/completions'), 'responses': ('/bili/responses/', '/v1/responses'), 'gemini': ('/bili/google/', None)}
CLEAN_STOP = {'messages': 'end_turn', 'chat': 'stop', 'responses': 'completed', 'gemini': 'STOP'}


def client_path(fmt, model):
    return ENDPOINTS[fmt][1] or '/v1beta/models/%s:streamGenerateContent?alt=sse' % model


def client_body(fmt, model, system, msgs):
    """One streamed client request in the selected public format, carrying the same conversation."""
    if fmt == 'messages':
        return {'model': model, 'system': system, 'stream': True, 'max_tokens': 1024, 'messages': msgs}
    sysmsg = ''.join(b['text'] for b in system)
    if fmt == 'chat':
        return {'model': model, 'stream': True, 'max_tokens': 1024, 'messages': [{'role': 'system', 'content': sysmsg}] + msgs}
    if fmt == 'responses':
        return {'model': model, 'stream': True, 'store': False, 'max_output_tokens': 1024, 'instructions': sysmsg,
                'input': [{'type': 'message', 'role': m['role'], 'content': [{'type': 'input_text' if m['role'] == 'user' else 'output_text', 'text': m['content']}]} for m in msgs]}
    return {'systemInstruction': {'parts': [{'text': sysmsg}]}, 'generationConfig': {'maxOutputTokens': 1024},
            'contents': [{'role': 'user' if m['role'] == 'user' else 'model', 'parts': [{'text': m['content']}]} for m in msgs]}


def parse_stream(fmt, wire):
    """Client-visible text, tool calls, clean stop and event shape of one stream."""
    if fmt == 'messages':
        text, tools, stop = parse_client_sse(wire)
        return text, tools, stop, re.findall(r'^event: (\S+)', wire, re.M)
    text, tools, stop, events = '', [], None, []
    for chunk in wire.split('\n\n'):
        ev = next((l[6:].strip() for l in chunk.splitlines() if l.startswith('event:')), None)
        data = ''.join(l[5:].strip() for l in chunk.splitlines() if l.startswith('data:'))
        if not data: continue
        if data == '[DONE]': events.append('[DONE]'); continue
        try: e = json.loads(data)
        except ValueError: events.append('INVALID'); continue
        if 'error' in e and fmt != 'responses': events.append('error'); continue
        if fmt == 'chat':
            events.append('chunk')
            for c in e.get('choices') or []:
                d = c.get('delta') or {}
                text += d.get('content') or ''; tools += [t['function']['name'] for t in d.get('tool_calls') or [] if (t.get('function') or {}).get('name')]
                stop = c.get('finish_reason') or stop
        elif fmt == 'responses':
            events.append(ev or e.get('type'))
            if e.get('type') == 'response.output_text.delta': text += e.get('delta', '')
            if e.get('type') == 'response.output_item.added' and e['item'].get('type') == 'function_call': tools.append(e['item'].get('name'))
            if e.get('type') in ('response.completed', 'response.failed', 'response.incomplete'): stop = e['response'].get('status')
        else:
            events.append('chunk')
            for c in e.get('candidates') or []:
                for part in (c.get('content') or {}).get('parts') or []:
                    text += part.get('text', ''); tools += [part['functionCall']['name']] if 'functionCall' in part else []
                stop = c.get('finishReason') or stop
    return text, tools, stop, [e for i, e in enumerate(events) if i == 0 or e != events[i - 1]]


def chapter():
    return f'{NEEDLE} synthetic chapter.\n' + '\n'.join(f'{NEEDLE} line {i:03d}: the archive keeps deterministic filler text about lanterns, rivers and ledgers number {i}.' for i in range(400))


def filler(i, lines):
    # Bili always keeps the newest preserveRecentTokens (5000) visible, so turns after the chapter must exceed that.
    return f'filler turn {i}: acknowledge briefly.\n' + '\n'.join(f'filler {i} line {j:03d}: steady deterministic padding about maps, bells and harbours.' for j in range(lines))


def ledger(tmp):
    # Bili's own usage rows: the upstream origin and credential fingerprint it attributed each request to.
    db = tmp / 'data/billion-context/sessions/index.db'
    if not db.exists(): return {'error': 'no index.db'}
    import sqlite3
    c = sqlite3.connect('file:%s?mode=ro' % db, uri=True)
    ups, keys = [], []
    for (payload,) in c.execute("select payload from egress_usage where row_type='S' order by op_seq"):
        j = json.loads(payload); smp = (j.get('payload') or j).get('s') or {}
        ups.append(smp.get('upstream')); keys.append(smp.get('keyFp'))
    origins = [o for (o,) in c.execute('select origin from sessions')]
    return {'samples': len(ups), 'upstreams': sorted({u for u in ups if u}), 'distinct_keyfp': len({k for k in keys if k}), 'keyfp_values': sorted({k for k in keys if k}),
            'keyfp_present': sum(1 for k in keys if k), 'session_origins': origins}


def run(a):
    plugin = next(p for p in P(a.plugin_dir).iterdir() if p.name in ('bili-executor.so', 'bili-executor.dylib'))
    scratch = P(a.scratch or tempfile.gettempdir()); scratch.mkdir(parents=True, exist_ok=True)
    tmp = P(tempfile.mkdtemp(prefix='bili-fold-%s-%s-' % (a.arm, a.session_header), dir=scratch))
    bili_js = P(a.bili) / 'dist/index.js'
    record = []
    provider_key = secrets.token_urlsafe(32)
    real = None
    if a.real_url:
        token = os.environ.get(a.real_token_env or '')
        assert token, 'real-provider mode needs the token in the environment variable named by --real-token-env'
        real = {'url': a.real_url.rstrip('/'), 'token': token}
    H, pstate = provider(record, provider_key, real)
    prov = http.server.ThreadingHTTPServer(('127.0.0.1', 0), H)
    threading.Thread(target=prov.serve_forever, daemon=True).start()
    prov_url = 'http://127.0.0.1:%d' % prov.server_address[1]

    def port():
        with socket.socket() as s: s.bind(('127.0.0.1', 0)); return s.getsockname()[1]
    base_env = {'PATH': '/usr/local/bin:/usr/bin:/bin:' + os.path.dirname(sys.executable), 'HOME': str(tmp), 'XDG_STATE_HOME': str(tmp / 'state'),
                'XDG_CONFIG_HOME': str(tmp / 'config'), 'XDG_DATA_HOME': str(tmp / 'data'), 'XDG_CACHE_HOME': str(tmp / 'cache'),
                **{k: 'http://127.0.0.1:9' for k in ('HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy', 'ALL_PROXY')},
                'NO_PROXY': '127.0.0.1,localhost', 'no_proxy': '127.0.0.1,localhost'}
    hp = port(); host = 'http://127.0.0.1:%d' % hp
    # The plugin's callback origin is the logical upstream Bili sees; operators key policy on it like any provider URL.
    cb_addr = '127.0.0.1:%d' % port(); callback = 'http://' + cb_addr
    # Same topology as bili-path-compare/fixture.py: both arms traverse the host; only the plugin arm uses bc/.
    lane, profile = next(iter(json.loads(P(a.config).read_bytes())['providers'].items()))
    # Import only inert window and pressure settings. Never import proxy routes or credentials.
    row = profile['models'][a.model]; policy = profile['compress']
    model_row = {k:row[k] for k in ('context','output')}
    if 'minPressureBenefitTokens' in row.get('compress', {}):
        model_row['compress'] = {'minPressureBenefitTokens': row['compress']['minPressureBenefitTokens']}
    safe = {'models':{a.model:model_row}, 'compress':{k:policy[k] for k in ('maxContextLimit','promptPack')}}
    # 'lane' mirrors a production Bili config that names only the provider lane; 'lane+callback' adds the plugin's callback origin.
    routes = {'fixture': (lane, host, callback), 'lane': (lane,), 'lane+callback': (lane, callback)}[a.bili_routes]
    cfg = {'providers':{r:safe for r in routes}}
    (tmp / 'bili.json').write_text(json.dumps(cfg))
    procs = []

    def launch(cmd, env, name):
        f = (tmp / (name + '.log')).open('wb'); p = subprocess.Popen(cmd, cwd=tmp, env=env, stdout=f, stderr=f); procs.append(p); return p

    def get(url, headers=None):
        with opener.open(urllib.request.Request(url, headers=headers or {}), timeout=8) as r: return json.load(r)

    def wait(cond, what):
        for _ in range(300):
            assert all(p.poll() is None for p in procs), ('child exited', what)
            try:
                if cond(): return
            except (OSError, ValueError, KeyError): pass
            time.sleep(0.1)
        raise RuntimeError('timeout: ' + what)
    result = {'arm': a.arm, 'format': a.format, 'session_header': a.session_header, 'model': a.model, 'bili_sha256': sha(bili_js), 'config_sha256': sha(a.config),
              'plugin_sha256': sha(plugin), 'host_sha256': sha(a.host), 'tmp': str(tmp),
              'usage_note': 'stub usage (input 300) is synthetic; no USD attribution' if not real else 'real provider usage via ' + real['url'] + '; the fold turn (compress tool call) and the truncation probe stay synthetic'}
    try:
        sc_port = port(); sidecar = 'http://127.0.0.1:%d' % sc_port
        launch([shutil.which('node') or 'node', str(bili_js), 'start', '--port', str(sc_port), '--no-auto-update'],
               {**base_env, 'ACP_HOST': '127.0.0.1', 'BILI_CONFIG_FILE': str(tmp / 'bili.json'), 'BILI_SQLITE_AUTO_DOWNLOAD': '0',
                'BILI_RELEASE_NOTES_CHECK': '0', 'BILI_ADVISORY_CHECK': '0'}, 'sidecar')
        wait(lambda: get(sidecar + '/__bili/health').get('ok') is True, 'sidecar health')
        auth = {'authorization': 'Bearer fixture-client'}
        pdir = tmp / 'plugins'; pdir.mkdir(); shutil.copyfile(plugin, pdir / plugin.name)
        (tmp / 'auth').mkdir(); (tmp / 'auth/bili.json').write_text(json.dumps({'type': 'bili-executor', 'email': 'fixture@example.invalid'}))
        hcfg = {'config-version': 8, 'server': {'host': '127.0.0.1', 'port': hp, 'discovery': {'enabled': False}},
                'management': {'disable-control-panel': True}, 'oauth': {'auth-dir': str(tmp / 'auth')}, 'access': {'api-keys': ['fixture-client', 'fixture-unassigned']},
                'api-keys': {'claude': [{'name': 'fixture-provider', 'base-url': prov_url, 'keys': [{'api-key': provider_key}], 'models': [{'name': a.model}]}]},
                'plugins': {'enabled': True, 'dir': str(pdir), 'configs': {'bili-executor': {'enabled': True}}}}
        if a.passthrough_headers: hcfg['passthrough-headers'] = True
        (tmp / 'host.json').write_text(json.dumps(hcfg))
        launch([a.host, '-local-model', '-config', str(tmp / 'host.json')],
               {**base_env, 'BILI_EXPERIMENTAL_MESSAGES_JSON': '1', 'BILI_EXPERIMENTAL_MESSAGES_STREAM': '1', 'BILI_EXPERIMENTAL_RESPONSES': '1', 'BILI_EXPERIMENTAL_RESPONSES_STREAM': '1',
                'BILI_EXPERIMENTAL_GEMINI_JSON': '1', 'BILI_EXPERIMENTAL_GEMINI_STREAM': '1',
                'BILI_SIDECAR_URL': sidecar, 'BILI_CALLER_SCOPE': CALLER_SCOPE, 'BILI_CALLBACK_ADDR': cb_addr}, 'host')
        wait(lambda: 'bc/' + a.model in {e['id'] for e in get(host + '/v1/models', auth)['data']}, 'host bc/ model')
        model = 'bc/' + a.model if a.arm == 'plugin' else a.model
        url = host + client_path(a.format, model) if a.arm == 'plugin' else sidecar + ENDPOINTS[a.format][0] + host + client_path(a.format, model)
        hdrs = {**auth, 'content-type': 'application/json', 'anthropic-version': '2023-06-01', 'anthropic-beta': 'extended-cache-ttl-2025-04-11'}
        hdrs.update(IDENTITY[a.session_header])
        salt = ('run-salt %s. ' % secrets.token_hex(8)) if real else ''
        system = [{'type': 'text', 'text': salt + 'Fixed synthetic system context for the fold fixture. ' * 200, 'cache_control': {'type': 'ephemeral', 'ttl': '1h'}}]
        users = ['opening task: keep a short synthetic conversation going.', chapter()] + [filler(i, a.filler_lines) for i in range(1, a.pre_turns)] + [f'{TRIGGER}: please fold the old chapter now.'] + [f'post-fold matched turn {i}.' for i in range(a.post_turns)]
        msgs, turns = [], []
        for t, u in enumerate(users):
            msgs.append({'role': 'user', 'content': u})
            before = len(record)
            body = json.dumps(client_body(a.format, model, system, msgs)).encode()
            req = urllib.request.Request(url, data=body, method='POST', headers=hdrs)
            with opener.open(req, timeout=120) as r:
                wire = r.read().decode(); status = r.status; xs = r.headers.get('x-bili-session')
                assert r.headers.get('x-cpa-bili-session') is None, ('private session header leaked to client', r.headers.get('x-cpa-bili-session'))
            text, tool_uses, stop, _ = parse_stream(a.format, wire)
            turns.append({'turn': t, 'kind': 'opening' if t == 0 else 'chapter' if t == 1 else 'trigger' if TRIGGER in u else 'post' if t > a.pre_turns + 1 else 'filler', 'status': status,
                          'x_bili_session': xs, 'client_text': text[:400], 'client_tool_uses': tool_uses, 'client_stop': stop,
                          'provider_requests': list(range(before, len(record)))})
            assert status == 200, (status, wire[:400])
            if tool_uses: result['client_received_tool_use'] = True; break
            # Real replies differ between arms; a fixed assistant turn keeps both arms' histories identical.
            msgs.append({'role': 'assistant', 'content': 'FIXTURE_OK' if real else text})
        result['turns'] = turns
        result['compress_issued'] = pstate['issued']
        result['provider'] = [info for info, _ in record]
        (tmp / 'provider-bodies.jsonl').write_text(''.join(canon(b) + '\n' for _, b in record))
        rows = get(sidecar + '/__bili/sessions')['sessions']
        sessions = []
        for row in rows:
            d = get(sidecar + '/__bili/sessions/%s/detail' % urllib.request.quote(row['id'], safe=''))
            blocks = d.get('blocks') or (d.get('state') or {}).get('blocks')
            sessions.append({'id': row['id'], 'foldCount': row.get('foldCount'), 'row_keys': sorted(row), 'detail_keys': sorted(d),
                             'blocks': [{k: b.get(k) for k in ('blockId', 'startRef', 'endRef', 'compressedTokens')} for b in blocks] if isinstance(blocks, list) else blocks,
                             'requests': row.get('requests'), 'turns': row.get('turns'),
                             'model': row.get('model'), 'contextWindow': row.get('contextWindow'), 'activePack': d.get('activePack')})
        result['bili_sessions'] = sessions
        result['bili_upstreams'] = sorted({(q.get('upstreamOrigin') or '') for q in get(sidecar + '/__bili/sessions')['sessions']})
        result['callback_origin'] = callback
        log = tmp / 'state/billion-context/bili.log'
        lt = log.read_text(errors='replace') if log.exists() else ''
        result['log_compress_lines'] = [l[-300:] for l in lt.splitlines() if 'Compressed' in l or 'compress' in l.lower() and ('fold' in l.lower() or 'FAIL' in l)][-12:]
        result['log_session_lines'] = [l[-260:] for l in lt.splitlines() if 'session' in l.lower() and ('fallback' in l.lower() or 'resolved' in l.lower() or 'split' in l.lower() or 'new session' in l.lower())][-12:]
        # Continuity among the post-fold matched turns: is the previous request's cached prefix (through its last
        # message checkpoint, cache_control stripped) a byte-identical prefix of the next one?
        reqs = result['provider']; cont = []
        for x, y in zip(reqs, reqs[1:]):
            k = x['last_msg_checkpoint']
            lcp = next((i for i, (p, q) in enumerate(zip(x['msg_hashes'], y['msg_hashes'])) if p != q), min(len(x['msg_hashes']), len(y['msg_hashes'])))
            lcpn = next((i for i, (p, q) in enumerate(zip(x['msg_hashes_notime'], y['msg_hashes_notime'])) if p != q), min(len(x['msg_hashes']), len(y['msg_hashes'])))
            same = x['system'] == y['system'] and x['tools'] == y['tools']
            # These hashes compare parsed request components, not a provider cache key or an observed cache hit.
            cont.append({'from': x['i'], 'to': y['i'], 'system_same': x['system'] == y['system'], 'tools_same': x['tools'] == y['tools'], 'lcp_messages': lcp, 'lcp_messages_norm': lcpn,
                         'prev_checkpoint_msg': k, 'prev_checkpoint_prefix_reused': same and k is not None and lcp > k,
                         'prev_checkpoint_prefix_reused_norm': same and k is not None and lcpn > k,
                         'prev_breakpoint_raw_in_next': bool(x['breakpoints']) and x['breakpoints'][-1]['raw'] in {b['raw'] for b in y['breakpoints']},
                         'summary_substituted': not x['summary_present'] and y['summary_present'], 'summary_msg': y['summary_msg']})
        result['continuity'] = cont

        # Probes after the measured conversation; they never change the counts asserted above.
        def session_requests(): return {q['id']: q.get('requests') for q in get(sidecar + '/__bili/sessions')['sessions']}

        def probe(url, model, headers, messages):
            before, seen = len(record), session_requests()
            body = json.dumps(client_body(a.format, model, system, messages)).encode()
            try:
                with opener.open(urllib.request.Request(url, data=body, method='POST', headers=headers), timeout=120) as r:
                    status, xs, wire = r.status, r.headers.get('x-bili-session'), r.read().decode()
            except urllib.error.HTTPError as e:
                status, xs, wire = e.code, e.headers.get('x-bili-session'), e.read().decode(errors='replace')
            after = session_requests()
            view = parse_stream(a.format, wire) if status == 200 else ('', [], None, [])
            return {'status': status, 'x_bili_session': xs, 'provider_requests': len(record) - before, 'client_text': view[0][:200] if status == 200 else wire[:300],
                    'client_stop': view[2], 'client_events': view[3], 'wire': wire[:3000],
                    'sessions_advanced': sorted(k for k in after if (after[k] or 0) != (seen.get(k) or 0)), 'new_sessions': sorted(set(after) - set(seen)),
                    'provider_view': [{k: info[k] for k in ('needle_present', 'summary_present', 'n_messages')} for info, _ in record[before:]]}
        probes = {}
        # Client rewrites history: edits an earlier filler turn, keeps the rest, and asks again.
        rewritten = [dict(m) for m in msgs]
        k = next(i for i, m in enumerate(rewritten) if m['role'] == 'user' and m['content'].startswith('filler'))
        rewritten[k] = {'role': 'user', 'content': rewritten[k]['content'].replace('filler', 'edited filler', 1)}
        probes['rewrite'] = probe(url, model, hdrs, rewritten + [{'role': 'user', 'content': 'after a client-side history rewrite.'}])
        # The same model without bc/ goes straight to the provider through the host.
        probes['plain'] = probe(host + client_path(a.format, a.model), a.model, hdrs, [{'role': 'user', 'content': 'plain host control.'}])
        if a.arm == 'plugin':
            # Authenticated host client with no sidecar assignment: denied before any provider call.
            probes['unassigned'] = probe(url, model, {**hdrs, 'authorization': 'Bearer fixture-unassigned'}, [{'role': 'user', 'content': 'unassigned caller.'}])
        # Provider stream cut before its terminal event, on a fresh session so the fold session is untouched.
        probes['truncated'] = probe(url, model, {k: v for k, v in hdrs.items() if k not in ('x-session-id', 'x-session-affinity')} | {'x-session-id': 'fixture-truncated'},
                                    [{'role': 'user', 'content': TRUNCATE + ' stream cut.'}])
        result['probes'] = probes
        result['probe_provider'] = [info for info, _ in record[len(result['provider']):]]
    except Exception as e:
        result['error'] = repr(e)[:2000]; result.setdefault('provider', [info for info, _ in record]); raise
    finally:
        for p in procs: p.terminate()
        for p in procs:
            try: p.wait(timeout=10)
            except subprocess.TimeoutExpired: p.kill(); p.wait()
        prov.shutdown()
        result['ledger'] = ledger(tmp)
        P(a.out).write_text(json.dumps(result, indent=1))
    # Bili 0.1.218 does not set foldCount (and counts one request fewer) on Gemini sessions; the stored block is the fold evidence there.
    fold_sessions = [s for s in result.get('bili_sessions', []) if s.get('foldCount') or (a.format == 'gemini' and s.get('blocks') == 1)]
    post = [c for c in result.get('continuity', [])]
    print(json.dumps({'arm': a.arm, 'format': a.format, 'session_header': a.session_header, 'compress_issued': result.get('compress_issued'), 'client_received_tool_use': result.get('client_received_tool_use', False),
                      'bili_sessions': len(result.get('bili_sessions', [])), 'fold_counts': [s.get('foldCount') for s in result.get('bili_sessions', [])],
                      'x_bili_sessions': sorted({t['x_bili_session'] for t in result.get('turns', []) if t['x_bili_session']}),
                      'model': a.model, 'provider_requests': len(result.get('provider', [])),
                      'post_fold_provider_requests': sum(1 for q in result.get('provider', []) if q['summary_present']), 'run_dir': str(tmp), 'continuity_reused': [c['prev_checkpoint_prefix_reused'] for c in post]}))
    if not a.keep: shutil.rmtree(tmp, ignore_errors=True)
    assert len(result['bili_sessions']) == len(fold_sessions) == 1, 'session split or no fold'
    session = fold_sessions[0]; observed = session['id']; expected = IDENTITY[a.session_header].get('x-session-affinity') or IDENTITY[a.session_header].get('x-session-id')
    assert session['foldCount'] == (None if a.format == 'gemini' else 1) and session['blocks'] == 1 and pstate['issued'] == 1
    assert len(result['provider']) == len(users) + 1 and session['requests'] == len(users) + (a.format != 'gemini')
    assert len(turns) == len(users) and all(t['client_stop'] == CLEAN_STOP[a.format] and not t['client_tool_uses'] for t in turns)
    trigger = next(t for t in turns if t['kind'] == 'trigger'); assert (real or 'FOLD_DONE' in trigger['client_text']) and len(trigger['provider_requests']) == 2
    if real:
        bad = [(q['i'], q.get('real_status'), q.get('real_error')) for q in reqs if q.get('reply') == 'real' and q.get('real_status') != 200]
        assert not bad, ('real provider errors', bad)
    assert all(not q['headers']['x-session-id'] and not q['headers']['x-session-affinity'] for q in reqs)
    # Only Messages lets the client set a 1h system checkpoint; other formats leave cache markers to Bili and the host.
    if a.format == 'messages':
        assert all(('/system/0', {'type':'ephemeral', 'ttl':'1h'}) in q['checkpoints'] for q in reqs)
    assert any(q['needle_present'] for q in reqs[:trigger['provider_requests'][0]+1])
    after = reqs[trigger['provider_requests'][1]:]; assert len(after) == a.post_turns+1 and all(q['summary_present'] and not q['needle_present'] for q in after)
    assert (observed == expected if expected else observed.startswith('pfa-')), ('selected Bili session', observed, 'expected', expected or 'history fallback')
    want_window = json.loads(P(a.config).read_bytes())['providers'][lane]['models'][a.model]['context']
    assert session['model'] == a.model and session['contextWindow'] == want_window, ('Bili model row', session['model'], session['contextWindow'], 'expected', a.model, want_window)
    # Exactly one credential fingerprint: Bili must attribute every request to the one client key.
    # Bili 0.1.218 writes no ledger rows for Gemini sessions; there both arms must show none.
    led = result['ledger']
    assert (led['samples'] == 0) if a.format == 'gemini' else (len(led['upstreams']) == 1 and led['distinct_keyfp'] == 1 and led['keyfp_present'] == led['samples']), ('Bili upstream or credential attribution', led)
    pr = result['probes']
    assert pr['plain']['status'] == 200 and pr['plain']['provider_requests'] == 1 and not pr['plain']['sessions_advanced'] and not pr['plain']['new_sessions'], ('plain model reached Bili', pr['plain'])
    assert pr['rewrite']['status'] == 200 and pr['rewrite']['provider_requests'] == 1, ('history rewrite', pr['rewrite'])
    tr = pr['truncated']
    assert tr['provider_requests'] == 1 and tr['client_stop'] in (None, 'failed', 'incomplete') and 'message_stop' not in tr['client_events'] and (a.format != 'messages' or tr['client_events'][-1:] == ['error']), ('truncated stream must end in an error, not a clean stop', tr['client_events'])
    if a.arm == 'plugin':
        assert pr['unassigned']['status'] == 403 and pr['unassigned']['provider_requests'] == 0 and not pr['unassigned']['sessions_advanced'], ('unassigned caller', pr['unassigned'])
    assert all(t['x_bili_session'] == observed for t in turns), ('client-visible X-Bili-Session', [t['x_bili_session'] for t in turns], 'expected', observed)
    return 0


def compare(a):
    x, y = (json.loads(P(p).read_text()) for p in (a.a, a.b))
    assert x['model'] == y['model'] and x.get('format', 'messages') == y.get('format', 'messages') and x['provider'] and y['provider'] and not (x.get('error') or y.get('error'))
    out = []
    for p, q in zip(x['provider'], y['provider']):
        out.append({'i': p['i'], 'reply': (p.get('reply'), q.get('reply')), 'system_same': p['system'] == q['system'], 'tools_same': p['tools'] == q['tools'],
                    'messages_same': p['msg_hashes_notime'] == q['msg_hashes_notime'], 'checkpoints_same': p['checkpoints'] == q['checkpoints'],
                    'messages_same_raw': p['msg_hashes'] == q['msg_hashes'],
                    'first_diff_msg_raw': next((i for i, (u, v) in enumerate(zip(p['msg_hashes'], q['msg_hashes'])) if u != v), None),
                    'breakpoints_norm_same': [b['norm'] for b in p['breakpoints']] == [b['norm'] for b in q['breakpoints']],
                    'breakpoints_raw_same': [b['raw'] for b in p['breakpoints']] == [b['raw'] for b in q['breakpoints']],
                    'first_diff_msg': next((i for i, (u, v) in enumerate(zip(p['msg_hashes_notime'], q['msg_hashes_notime'])) if u != v), None) if p['msg_hashes_notime'] != q['msg_hashes_notime'] else None,
                    'n_messages': (p['n_messages'], q['n_messages']), 'needle': (p['needle_present'], q['needle_present']), 'summary': (p['summary_present'], q['summary_present'])})
    # Rewrite probe: the request after a client-side history edit must match too.
    rw = [i.get('msg_hashes_notime') for i in (x.get('probe_provider') or [{}])[:1] + (y.get('probe_provider') or [{}])[:1]]
    rewrite_same = len(rw) == 2 and rw[0] is not None and rw[0] == rw[1] and x['probe_provider'][0]['system'] == y['probe_provider'][0]['system'] and x['probe_provider'][0]['checkpoints'] == y['probe_provider'][0]['checkpoints']
    # A cut stream must reach the client as the same event sequence on both paths.
    # Events up to the first error and the error text must match. Chat must match exactly: the plugin appends
    # Bili's [DONE] to its error chunk. The host's Responses framer drops every frame after `event: error`, so
    # Bili's trailing response.failed cannot reach the client; that tail is reported, and allowed only in that shape.
    cut = [r['probes']['truncated']['client_events'] for r in (x, y)]
    def until_error(ev): return ev[:ev.index('error') + 1] if 'error' in ev else ev
    def error_text(r):
        m = re.search(r'"message":\s*"((?:[^"\\]|\\.)*)"', r['probes']['truncated'].get('wire') or '')
        return re.sub(r'\d+ text chars', 'N text chars', m.group(1)) if m else None
    host_tail = {'responses': ['response.failed']}.get(x.get('format'), [])
    tails = [c[len(until_error(c)):] for c in cut]
    cut_same = until_error(cut[0]) == until_error(cut[1]) and error_text(x) == error_text(y) and (tails[0] == tails[1] or (tails[0] == host_tail and tails[1] == []))
    keyfp = [(r['ledger'].get('keyfp_values'), r['ledger']['keyfp_present'] == r['ledger']['samples']) for r in (x, y)]
    print(json.dumps({'a': (x['arm'], x['session_header']), 'b': (y['arm'], y['session_header']), 'counts': (len(x['provider']), len(y['provider'])), 'rewrite_same': rewrite_same,
                      'truncated_events': cut, 'truncated_error_text': (error_text(x), error_text(y)), 'cut_same': cut_same, 'keyfp': keyfp, 'per_request': out}, indent=1))
    return 0 if rewrite_same and cut_same and keyfp[0] == keyfp[1] and len(x['provider']) == len(y['provider']) and all(o['system_same'] and o['tools_same'] and o['messages_same'] and o['checkpoints_same'] and o['breakpoints_norm_same'] for o in out) else 4


ap = argparse.ArgumentParser(); sub = ap.add_subparsers(dest='cmd', required=True)
r = sub.add_parser('run')
r.add_argument('--arm', choices=['plugin', 'standalone'], required=True)
r.add_argument('--session-header', choices=tuple(IDENTITY), default='affinity')
r.add_argument('--format', choices=tuple(ENDPOINTS), default='messages', help='client wire format; every turn streams')
r.add_argument('--bili-routes', choices=('fixture', 'lane', 'lane+callback'), default='fixture')
r.add_argument('--host', required=True); r.add_argument('--plugin-dir', required=True); r.add_argument('--bili', required=True); r.add_argument('--config', required=True)
r.add_argument('--model', default='claude-sonnet-5-5'); r.add_argument('--pre-turns', type=int, default=6); r.add_argument('--post-turns', type=int, default=3); r.add_argument('--filler-lines', type=int, default=120)
r.add_argument('--passthrough-headers', action='store_true', help='host passthrough-headers: true (forwards executor response headers)')
r.add_argument('--real-url', help='forward ordinary turns to this Anthropic Messages origin and record its usage (costs tokens)')
r.add_argument('--real-token-env', help='name of the environment variable holding the bearer token for --real-url')
r.add_argument('--scratch', help='parent for the unique run dir (default: tempfile.gettempdir())'); r.add_argument('--out', required=True); r.add_argument('--keep', action='store_true')
c = sub.add_parser('compare'); c.add_argument('a'); c.add_argument('b')
if __name__ == '__main__':
    a = ap.parse_args()
    sys.exit(run(a) if a.cmd == 'run' else compare(a))
