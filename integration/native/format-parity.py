#!/usr/bin/env python3
"""Standalone Bili vs host plugin across client formats: Messages, Chat Completions and Responses, each
streamed and unstreamed. Each arm starts its own CLIProxyAPI host (plugin loaded), Bili sidecar and a
loopback Anthropic provider stub. The standalone arm sends the client to Bili, which forwards to the host;
the plugin arm sends the client to the host with the bc/ model. Every case is a three-turn conversation.

  run:     format-parity.py run --arm plugin|standalone --host BIN --bili PKG --plugin-dir DIR --config JSON --out FILE.json
  compare: format-parity.py compare A.json B.json

Synthetic only: fresh HOME, dead outbound proxy, fixture credentials, stub usage.
"""
import argparse, hashlib, http.server, json, os, pathlib, re, secrets, shutil, socket, subprocess, sys, tempfile, threading, time, urllib.error, urllib.request

P = pathlib.Path
CALLER_SCOPE = '4bc4225375004b0b779a820c24e3452a714cb86940ee61ae3b76182b97f25b1c'
TIME_ATTR = re.compile(r' time=\\"[0-9: -]+\\"|\d{4}-\d\d-\d\d \d\d:\d\d:\d\d')
opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
CASE_TAG = re.compile(r'turn \d of (\S+):')
CASES = [(f, s) for f in ('messages', 'chat', 'responses', 'gemini') for s in (False, True)]
PATHS = {'messages': ('/bili/anthropic/', '/v1/messages'), 'chat': ('/bili/', '/v1/chat/completions'), 'responses': ('/bili/responses/', '/v1/responses'), 'gemini': ('/bili/google/', None)}


def canon(o): return json.dumps(o, sort_keys=True, ensure_ascii=False, separators=(',', ':'))
def h(o): return hashlib.sha256(TIME_ATTR.sub('', canon(o)).encode()).hexdigest()[:16]


def strip_cc(o):
    if isinstance(o, list): return [strip_cc(x) for x in o]
    if isinstance(o, dict): return {k: strip_cc(v) for k, v in o.items() if k != 'cache_control'}
    return o


def checkpoints(o, path=''):
    if isinstance(o, list): return [v for i, x in enumerate(o) for v in checkpoints(x, f'{path}/{i}')]
    if not isinstance(o, dict): return []
    return ([(path, o['cache_control'])] if 'cache_control' in o else []) + [v for k, x in o.items() for v in checkpoints(x, f'{path}/{k}')]


def provider(record, key):
    class H(http.server.BaseHTTPRequestHandler):
        def log_message(self, *x): pass

        def do_POST(self):
            if self.headers.get('x-api-key') != key and self.headers.get('Authorization') != 'Bearer ' + key:
                self.send_error(401); return
            body = json.loads(self.rfile.read(int(self.headers.get('content-length') or 0)) or b'{}')
            msgs = body.get('messages') or []
            # Reply depends only on the request, so both arms see identical provider output.
            text = 'REPLY-%d-%s' % (len(msgs), h(strip_cc(msgs))[:6])
            case = CASE_TAG.search(canon(msgs[-1]) if msgs else '')
            record.append({'case': case.group(1) if case else None, 'path': self.path, 'stream': bool(body.get('stream')), 'model': body.get('model'), 'n_messages': len(msgs),
                           'system': h(strip_cc(body.get('system'))), 'tools': h(strip_cc(body.get('tools'))), 'messages': [h(strip_cc(m)) for m in msgs],
                           'checkpoints': checkpoints({'system': body.get('system'), 'tools': body.get('tools'), 'messages': msgs}),
                           'top_keys': sorted(body), 'max_tokens': body.get('max_tokens'), 'reply': text})
            usage = {'input_tokens': 300, 'cache_read_input_tokens': 0, 'cache_creation_input_tokens': 0, 'output_tokens': 3}
            msg = {'id': 'msg_fx', 'type': 'message', 'role': 'assistant', 'model': body.get('model'), 'stop_sequence': None}
            if body.get('stream'):
                ev = [{'type': 'message_start', 'message': {**msg, 'content': [], 'stop_reason': None, 'usage': {**usage, 'output_tokens': 0}}},
                      {'type': 'content_block_start', 'index': 0, 'content_block': {'type': 'text', 'text': ''}},
                      {'type': 'content_block_delta', 'index': 0, 'delta': {'type': 'text_delta', 'text': text}}, {'type': 'content_block_stop', 'index': 0},
                      {'type': 'message_delta', 'delta': {'stop_reason': 'end_turn', 'stop_sequence': None}, 'usage': {'output_tokens': 3}}, {'type': 'message_stop'}]
                out, ctype = ''.join('event: %s\ndata: %s\n\n' % (e['type'], json.dumps(e)) for e in ev).encode(), 'text/event-stream'
            else:
                out, ctype = json.dumps({**msg, 'content': [{'type': 'text', 'text': text}], 'stop_reason': 'end_turn', 'usage': usage}).encode(), 'application/json'
            self.send_response(200); self.send_header('content-type', ctype); self.send_header('content-length', str(len(out))); self.end_headers(); self.wfile.write(out)
    return H


def client_view(fmt, stream, raw):
    """Decoded text, stop signal and (for streams) the event-type sequence the client received."""
    if not stream:
        j = json.loads(raw)
        if fmt == 'messages': return {'text': ''.join(p.get('text', '') for p in j['content']), 'stop': j.get('stop_reason')}
        if fmt == 'chat': return {'text': j['choices'][0]['message']['content'], 'stop': j['choices'][0].get('finish_reason')}
        if fmt == 'gemini': return {'text': ''.join(p.get('text', '') for p in j['candidates'][0]['content']['parts']), 'stop': j['candidates'][0].get('finishReason')}
        return {'text': ''.join(c.get('text', '') for o in j.get('output', []) for c in o.get('content') or [] if c.get('type') == 'output_text'), 'stop': j.get('status')}
    text, stop, events = '', None, []
    for chunk in raw.split('\n\n'):
        ev = next((l[6:].strip() for l in chunk.splitlines() if l.startswith('event:')), None)
        data = ''.join(l[5:].strip() for l in chunk.splitlines() if l.startswith('data:'))
        if not data: continue
        if data == '[DONE]': events.append('[DONE]'); continue
        try: e = json.loads(data)
        except ValueError: events.append('INVALID'); continue
        if fmt == 'gemini':
            events.append('chunk')
            for c in e.get('candidates') or []:
                text += ''.join(p.get('text', '') for p in (c.get('content') or {}).get('parts') or []); stop = c.get('finishReason') or stop
        elif fmt == 'chat':
            events.append('chunk')
            for c in e.get('choices') or []:
                text += (c.get('delta') or {}).get('content') or ''; stop = c.get('finish_reason') or stop
        else:
            events.append(ev or e.get('type'))
            if fmt == 'messages':
                if e.get('type') == 'content_block_delta': text += e['delta'].get('text', '')
                if e.get('type') == 'message_delta': stop = e['delta'].get('stop_reason')
            else:
                if e.get('type') == 'response.output_text.delta': text += e.get('delta', '')
                if e.get('type') in ('response.completed', 'response.failed', 'response.incomplete'): stop = e['response'].get('status')
    # Chat streams repeat 'chunk' per token; collapse runs so the shape, not the chunking, is compared.
    return {'text': text, 'stop': stop, 'events': [e for i, e in enumerate(events) if i == 0 or e != events[i - 1]]}


def request_body(fmt, stream, model, history, sysmsg):
    if fmt == 'messages':
        return {'model': model, 'stream': stream, 'max_tokens': 1024, 'system': [{'type': 'text', 'text': sysmsg, 'cache_control': {'type': 'ephemeral'}}], 'messages': history}
    if fmt == 'chat':
        return {'model': model, 'stream': stream, 'max_tokens': 1024, 'messages': [{'role': 'system', 'content': sysmsg}] + history}
    if fmt == 'gemini':
        return {'systemInstruction': {'parts': [{'text': sysmsg}]}, 'generationConfig': {'maxOutputTokens': 1024},
                'contents': [{'role': 'user' if m['role'] == 'user' else 'model', 'parts': [{'text': m['content']}]} for m in history]}
    return {'model': model, 'stream': stream, 'store': False, 'max_output_tokens': 1024, 'instructions': sysmsg,
            'input': [{'type': 'message', 'role': m['role'], 'content': [{'type': 'input_text' if m['role'] == 'user' else 'output_text', 'text': m['content']}]} for m in history]}


def run(a):
    plugin = next(p for p in P(a.plugin_dir).iterdir() if p.name in ('bili-executor.so', 'bili-executor.dylib'))
    scratch = P(a.scratch or tempfile.gettempdir()); scratch.mkdir(parents=True, exist_ok=True)
    tmp = P(tempfile.mkdtemp(prefix='bili-formats-%s-' % a.arm, dir=scratch))
    record, key = [], secrets.token_urlsafe(32)
    prov = http.server.ThreadingHTTPServer(('127.0.0.1', 0), provider(record, key))
    threading.Thread(target=prov.serve_forever, daemon=True).start()

    def port():
        with socket.socket() as s: s.bind(('127.0.0.1', 0)); return s.getsockname()[1]
    env = {'PATH': '/usr/local/bin:/usr/bin:/bin:' + os.path.dirname(sys.executable), 'HOME': str(tmp), 'XDG_STATE_HOME': str(tmp / 'state'),
           'XDG_CONFIG_HOME': str(tmp / 'config'), 'XDG_DATA_HOME': str(tmp / 'data'), 'XDG_CACHE_HOME': str(tmp / 'cache'),
           **{k: 'http://127.0.0.1:9' for k in ('HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy', 'ALL_PROXY')},
           'NO_PROXY': '127.0.0.1,localhost', 'no_proxy': '127.0.0.1,localhost'}
    hp = port(); host = 'http://127.0.0.1:%d' % hp
    cb_addr = '127.0.0.1:%d' % port(); callback = 'http://' + cb_addr
    lane, profile = next(iter(json.loads(P(a.config).read_bytes())['providers'].items()))
    row = profile['models'][a.model]
    safe = {'models': {a.model: {k: row[k] for k in ('context', 'output')}}, 'compress': {k: profile['compress'][k] for k in ('maxContextLimit', 'promptPack')}}
    (tmp / 'bili.json').write_text(json.dumps({'providers': {host: safe, callback: safe}}))
    procs = []

    def launch(cmd, e, name):
        f = (tmp / (name + '.log')).open('ab'); procs.append(subprocess.Popen(cmd, cwd=tmp, env=e, stdout=f, stderr=f))

    def stop_all():
        for p in procs: p.terminate()
        for p in procs:
            try: p.wait(timeout=10)
            except subprocess.TimeoutExpired: p.kill(); p.wait()
        procs.clear()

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
    result = {'arm': a.arm, 'model': a.model, 'schedule': a.schedule, 'cases': {}}
    sc = port(); sidecar = 'http://127.0.0.1:%d' % sc
    auth = {'authorization': 'Bearer fixture-client'}

    def start():
        launch([shutil.which('node') or 'node', str(P(a.bili) / 'dist/index.js'), 'start', '--port', str(sc), '--no-auto-update'],
               {**env, 'ACP_HOST': '127.0.0.1', 'BILI_CONFIG_FILE': str(tmp / 'bili.json'), 'BILI_SQLITE_AUTO_DOWNLOAD': '0', 'BILI_RELEASE_NOTES_CHECK': '0', 'BILI_ADVISORY_CHECK': '0'}, 'sidecar')
        wait(lambda: get(sidecar + '/__bili/health').get('ok') is True, 'sidecar health')
        pdir = tmp / 'plugins'; pdir.mkdir(exist_ok=True); shutil.copyfile(plugin, pdir / plugin.name)
        (tmp / 'auth').mkdir(exist_ok=True); (tmp / 'auth/bili.json').write_text(json.dumps({'type': 'bili-executor', 'email': 'fixture@example.invalid'}))
        hcfg = {'config-version': 8, 'server': {'host': '127.0.0.1', 'port': hp, 'discovery': {'enabled': False}},
                'management': {'disable-control-panel': True}, 'oauth': {'auth-dir': str(tmp / 'auth')}, 'access': {'api-keys': ['fixture-client']},
                'api-keys': {'claude': [{'name': 'fixture-provider', 'base-url': 'http://127.0.0.1:%d' % prov.server_address[1], 'keys': [{'api-key': key}], 'models': [{'name': a.model}]}]},
                'plugins': {'enabled': True, 'dir': str(pdir), 'configs': {'bili-executor': {'enabled': True}}}}
        (tmp / 'host.json').write_text(json.dumps(hcfg))
        launch([a.host, '-local-model', '-config', str(tmp / 'host.json')],
               {**env, 'BILI_EXPERIMENTAL_MESSAGES_JSON': '1', 'BILI_EXPERIMENTAL_MESSAGES_STREAM': '1', 'BILI_EXPERIMENTAL_RESPONSES': '1', 'BILI_EXPERIMENTAL_RESPONSES_STREAM': '1', 'BILI_EXPERIMENTAL_GEMINI_JSON': '1', 'BILI_EXPERIMENTAL_GEMINI_STREAM': '1',
                'BILI_SIDECAR_URL': sidecar, 'BILI_CALLER_SCOPE': CALLER_SCOPE, 'BILI_CALLBACK_ADDR': cb_addr}, 'host')
        wait(lambda: 'bc/' + a.model in {e['id'] for e in get(host + '/v1/models', auth)['data']}, 'host bc/ model')
    sysmsg = 'Fixed synthetic system context for format parity. ' * 40
    histories = {}

    def run_case(fmt, stream, turn_range):
            name = '%s-%s' % (fmt, 'stream' if stream else 'json')
            prefix, path = PATHS[fmt]
            if fmt == 'gemini':
                path = '/v1beta/models/%s:%s' % ('bc/' + a.model if a.arm == 'plugin' else a.model, 'streamGenerateContent?alt=sse' if stream else 'generateContent')
            url, model = (host + path, 'bc/' + a.model) if a.arm == 'plugin' else (sidecar + prefix + host + path, a.model)
            hdrs = {**auth, 'content-type': 'application/json', 'anthropic-version': '2023-06-01', 'x-session-id': 'parity-' + name}
            history, turns = histories.setdefault(name, ([], []))
            for t in turn_range:
                history.append({'role': 'user', 'content': 'turn %d of %s: answer briefly. ' % (t, name) + 'padding line. ' * 30})
                seen = sum(len(x['provider']) for x in turns)
                req = urllib.request.Request(url, data=json.dumps(request_body(fmt, stream, model, history, sysmsg)).encode(), method='POST', headers=hdrs)
                try:
                    t0 = time.monotonic()
                    with opener.open(req, timeout=120) as r: status, raw, xs, priv = r.status, r.read().decode(), r.headers.get('x-bili-session'), r.headers.get('x-cpa-bili-session')
                    elapsed_ms = round((time.monotonic() - t0) * 1000, 2)
                except urllib.error.HTTPError as e:
                    status, raw, xs, priv = e.code, e.read().decode(errors='replace'), e.headers.get('x-bili-session'), e.headers.get('x-cpa-bili-session')
                view = client_view(fmt, stream, raw) if status == 200 else {'error': raw[:400]}
                # Attribute provider requests by the case tag in the newest user message; cases may run in parallel.
                turns.append({'elapsed_ms': locals().get('elapsed_ms'), 'status': status, 'x_bili_session': xs, 'private_header': priv, 'client': view,
                              'provider': [r for r in record if r['case'] == name][seen:]})
                if status != 200: return
                history.append({'role': 'assistant', 'content': view['text']})
            result['cases'][name] = turns

    def run_all(turn_range):
        if a.schedule == 'concurrent':
            ts = [threading.Thread(target=run_case, args=(f, st, turn_range)) for f, st in CASES]
            for t in ts: t.start()
            for t in ts: t.join()
        else:
            for f, st in CASES: run_case(f, st, turn_range)
    try:
        start()
        if a.schedule == 'restart':
            # Cold restart of host and Bili between turns 2 and 3; Bili keeps its state directory, as a service restart would.
            run_all(range(2)); stop_all(); start(); run_all(range(2, 3))
        else:
            run_all(range(3))
        result['cases'] = {n: result['cases'][n] for n in sorted(result['cases'])}
        # The model row and window Bili chose are part of the session; a wrong row changes when Bili folds.
        result['bili_sessions'] = sorted((s['id'], s.get('requests'), s.get('model'), s.get('contextWindow')) for s in get(sidecar + '/__bili/sessions')['sessions'])
    except Exception as e:
        result['error'] = repr(e)[:2000]; raise
    finally:
        stop_all()
        prov.shutdown()
        P(a.out).write_text(json.dumps(result, indent=1))
        if not a.keep: shutil.rmtree(tmp, ignore_errors=True)
    bad = {n: [(t['status'], t['client'].get('error', '')[:120]) for t in ts if t['status'] != 200 or len(t['provider']) != 1 or t['private_header']] for n, ts in result['cases'].items()}
    bad = {n: v for n, v in bad.items() if v}
    print(json.dumps({'arm': a.arm, 'failing_cases': bad, 'bili_sessions': result['bili_sessions']}))
    return 1 if bad else 0


def compare(a):
    x, y = (json.loads(P(p).read_text()) for p in (a.a, a.b))
    rows, ok = [], True
    for name in x['cases']:
        for t, (p, q) in enumerate(zip(x['cases'][name], y['cases'].get(name, []))):
            pv = [{k: v for k, v in r.items() if k != 'path'} for r in p['provider']]
            qv = [{k: v for k, v in r.items() if k != 'path'} for r in q['provider']]
            row = {'case': name, 'turn': t, 'status': (p['status'], q['status']), 'provider_same': pv == qv,
                   'client_same': p['client'] == q['client'], 'x_bili_session': (p['x_bili_session'], q['x_bili_session'])}
            if not row['provider_same']:
                row['provider_diff'] = {k: (pv[0].get(k), qv[0].get(k)) for k in (pv[0] if pv and qv else {}) if pv[0].get(k) != qv[0].get(k)} if pv and qv else (len(pv), len(qv))
            if not row['client_same']: row['client_diff'] = (p['client'], q['client'])
            ok &= row['status'] == (200, 200) and row['provider_same'] and row['client_same'] and p['x_bili_session'] == q['x_bili_session']
            rows.append(row)
        ok &= len(x['cases'][name]) == len(y['cases'].get(name, [])) == 3
    sessions_same = x.get('bili_sessions') == y.get('bili_sessions')
    print(json.dumps({'a': x['arm'], 'b': y['arm'], 'bili_sessions_same': sessions_same, 'bili_sessions': (x.get('bili_sessions'), y.get('bili_sessions')), 'rows': rows}, indent=1))
    return 0 if ok and sessions_same else 4


ap = argparse.ArgumentParser(); sub = ap.add_subparsers(dest='cmd', required=True)
r = sub.add_parser('run')
for k in ('host', 'bili', 'plugin-dir', 'config', 'out'): r.add_argument('--' + k, required=True)
r.add_argument('--arm', choices=('plugin', 'standalone'), required=True); r.add_argument('--model', default='claude-opus-5-5')
r.add_argument('--scratch'); r.add_argument('--keep', action='store_true')
r.add_argument('--schedule', choices=('sequential', 'concurrent', 'restart'), default='sequential',
               help='concurrent: all cases in parallel; restart: stop and start host and Bili before the third turn')
c = sub.add_parser('compare'); c.add_argument('a'); c.add_argument('b')
a = ap.parse_args()
sys.exit(run(a) if a.cmd == 'run' else compare(a))
