#!/usr/bin/env python3
"""One conversation across the production rollout: old plugin, fold, then Bili config + plugin swap, then more turns.

Phase 1: Bili config names only the provider lane, host loads --old-plugin-dir. The conversation folds once.
Phase 2: following plugin/README.md rollout order, Bili restarts on the same state with the callback entry added,
then the host restarts with BILI_CALLBACK_ADDR and --new-plugin-dir. The same client conversation continues.
Reports which Bili sessions served each phase, whether the fold survived (summary instead of the chapter on the
wire), and the window Bili applied. Synthetic only, same isolation as messages-session-fold.py.

  messages-session-fold-swap: plugin-swap.py --identity id|affinity|none|claude-code --host BIN --bili PKG --config JSON \
      --old-plugin-dir DIR --new-plugin-dir DIR --out FILE.json
"""
import argparse, importlib.util, json, os, pathlib, shutil, subprocess, tempfile, threading, time, urllib.request, http.server

P = pathlib.Path
spec = importlib.util.spec_from_file_location('fold', P(__file__).with_name('messages-session-fold.py'))
fold = importlib.util.module_from_spec(spec); spec.loader.exec_module(fold)
IDENTITY = {**fold.IDENTITY, 'claude-code': {'x-claude-code-session-id': 'fixture-claude-code-session'}}


def main(a):
    tmp = P(tempfile.mkdtemp(prefix='bili-swap-%s-' % a.identity, dir=a.scratch))
    record = []; key = 'fixture-provider-key-swap'
    H, pstate = fold.provider(record, key)
    prov = http.server.ThreadingHTTPServer(('127.0.0.1', 0), H); threading.Thread(target=prov.serve_forever, daemon=True).start()
    prov_url = 'http://127.0.0.1:%d' % prov.server_address[1]
    port = lambda: (lambda s: (s.bind(('127.0.0.1', 0)), s.getsockname()[1], s.close())[1])(__import__('socket').socket())
    env0 = {'PATH': '/usr/local/bin:/usr/bin:/bin:' + os.path.dirname(os.sys.executable), 'HOME': str(tmp), 'XDG_STATE_HOME': str(tmp / 'state'),
            'XDG_CONFIG_HOME': str(tmp / 'config'), 'XDG_DATA_HOME': str(tmp / 'data'), 'XDG_CACHE_HOME': str(tmp / 'cache'),
            **{k: 'http://127.0.0.1:9' for k in ('HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy', 'ALL_PROXY')}, 'NO_PROXY': '127.0.0.1,localhost'}
    hp, sp = port(), port(); host, sidecar = 'http://127.0.0.1:%d' % hp, 'http://127.0.0.1:%d' % sp
    cb_addr = '127.0.0.1:%d' % port(); callback = 'http://' + cb_addr
    lane, profile = next(iter(json.loads(P(a.config).read_bytes())['providers'].items()))
    row = profile['models'][a.model]
    safe = {'models': {a.model: {k: row[k] for k in ('context', 'output') } | ({'compress': row['compress']} if 'compress' in row else {})},
            'compress': {k: profile['compress'][k] for k in ('maxContextLimit', 'promptPack')}}
    procs = {}
    get = lambda url, h=None: json.load(fold.opener.open(urllib.request.Request(url, headers=h or {}), timeout=8))

    def launch(name, cmd, env):
        f = (tmp / (name + '.log')).open('ab'); procs[name] = subprocess.Popen(cmd, cwd=tmp, env=env, stdout=f, stderr=f)

    def stop(name):
        p = procs.pop(name); p.terminate()
        try: p.wait(timeout=10)
        except subprocess.TimeoutExpired: p.kill(); p.wait()

    def wait(cond, what):
        for _ in range(300):
            assert all(p.poll() is None for p in procs.values()), ('child exited', what)
            try:
                if cond(): return
            except (OSError, ValueError, KeyError): pass
            time.sleep(0.1)
        raise RuntimeError('timeout: ' + what)

    def start_bili(routes):
        (tmp / 'bili.json').write_text(json.dumps({'providers': {r: safe for r in routes}}))
        launch('sidecar', [shutil.which('node') or 'node', str(P(a.bili) / 'dist/index.js'), 'start', '--port', str(sp), '--no-auto-update'],
               {**env0, 'ACP_HOST': '127.0.0.1', 'BILI_CONFIG_FILE': str(tmp / 'bili.json'), 'BILI_SQLITE_AUTO_DOWNLOAD': '0', 'BILI_RELEASE_NOTES_CHECK': '0', 'BILI_ADVISORY_CHECK': '0'})
        wait(lambda: get(sidecar + '/__bili/health').get('ok') is True, 'sidecar health')

    auth = {'authorization': 'Bearer fixture-client'}
    (tmp / 'auth').mkdir(); (tmp / 'auth/bili.json').write_text(json.dumps({'type': 'bili-executor', 'email': 'fixture@example.invalid'}))

    def start_host(plugin_dir, extra):
        pdir = tmp / 'plugins'; shutil.rmtree(pdir, ignore_errors=True); pdir.mkdir()
        plugin = next(p for p in P(plugin_dir).iterdir() if p.name == 'bili-executor.dylib'); shutil.copyfile(plugin, pdir / plugin.name)
        (tmp / 'host.json').write_text(json.dumps({'config-version': 8, 'server': {'host': '127.0.0.1', 'port': hp, 'discovery': {'enabled': False}},
            'management': {'disable-control-panel': True}, 'oauth': {'auth-dir': str(tmp / 'auth')}, 'access': {'api-keys': ['fixture-client']},
            'api-keys': {'claude': [{'name': 'fixture-provider', 'base-url': prov_url, 'keys': [{'api-key': key}], 'models': [{'name': a.model}]}]},
            'plugins': {'enabled': True, 'dir': str(pdir), 'configs': {'bili-executor': {'enabled': True}}}}))
        launch('host', [a.host, '-local-model', '-config', str(tmp / 'host.json')],
               {**env0, 'BILI_EXPERIMENTAL_MESSAGES_JSON': '1', 'BILI_EXPERIMENTAL_MESSAGES_STREAM': '1',
                'BILI_SIDECAR_URL': sidecar, 'BILI_CALLER_SCOPE': fold.CALLER_SCOPE, **extra})
        wait(lambda: 'bc/' + a.model in {e['id'] for e in get(host + '/v1/models', auth)['data']}, 'host bc/ model')
        return fold.sha(plugin)

    def sessions():
        return [{k: q.get(k) for k in ('id', 'foldCount', 'requests', 'model', 'contextWindow', 'upstreamOrigin')} for q in get(sidecar + '/__bili/sessions')['sessions']]

    model = 'bc/' + a.model
    hdrs = {**auth, 'content-type': 'application/json', 'anthropic-version': '2023-06-01', **IDENTITY[a.identity]}
    system = [{'type': 'text', 'text': 'Fixed synthetic system context for the fold fixture. ' * 200, 'cache_control': {'type': 'ephemeral', 'ttl': '1h'}}]
    msgs, turns = [], []

    def turn(phase, u):
        msgs.append({'role': 'user', 'content': u}); before = len(record)
        body = json.dumps(fold.client_body('messages', model, system, msgs)).encode()
        with fold.opener.open(urllib.request.Request(host + '/v1/messages', data=body, method='POST', headers=hdrs), timeout=120) as r:
            wire, status, xs = r.read().decode(), r.status, r.headers.get('x-bili-session')
        text, tools, stop, _ = fold.parse_stream('messages', wire)
        assert status == 200 and stop == 'end_turn' and not tools, (phase, status, stop, tools, wire[:300])
        reqs = [info for info, _ in record[before:]]
        turns.append({'phase': phase, 'x_bili_session': xs, 'text': text[:60], 'provider': [{k: q[k] for k in ('model', 'needle_present', 'summary_present', 'n_messages')} for q in reqs]})
        msgs.append({'role': 'assistant', 'content': text})

    out = {'identity': a.identity, 'model': a.model, 'run_dir': str(tmp)}
    try:
        start_bili([lane]); out['old_plugin_sha256'] = start_host(a.old_plugin_dir, {})
        for u in ['opening task: keep a short synthetic conversation going.', fold.chapter()] + [fold.filler(i, 120) for i in range(1, 6)] + [f'{fold.TRIGGER}: please fold the old chapter now.', 'pre-swap turn after the fold.']:
            turn('old', u)
        out['sessions_old'] = sessions()
        # Rollout order from plugin/README.md: Bili config + restart, then env + plugin + host restart.
        # --restart isolates which restart moves the session; 'both' is the documented rollout.
        stop('host')
        if a.restart in ('both', 'bili'): stop('sidecar'); start_bili([lane, callback])
        if a.restart == 'reload':
            (tmp / 'bili.json').write_text(json.dumps({'providers': {r: safe for r in (lane, callback)}}))
            out['bili_reload'] = json.load(fold.opener.open(urllib.request.Request(sidecar + '/__bili/config/reload', data=b'', method='POST'), timeout=8))
        out['restart'] = a.restart
        out['new_plugin_sha256'] = start_host(a.new_plugin_dir, {'BILI_CALLBACK_ADDR': cb_addr})
        for i in range(3): turn('new', f'post-swap turn {i}.')
        out['sessions_new'] = sessions()
    finally:
        for n in list(procs): stop(n)
        prov.shutdown()
        out['turns'] = turns; out['compress_issued'] = pstate['issued']; out['ledger'] = fold.ledger(tmp)
        P(a.out).write_text(json.dumps(out, indent=1))
    old_ids = {s['id'] for s in out['sessions_old']}; new_rows = [s for s in out['sessions_new'] if s['id'] not in old_ids or s['requests'] != next(o for o in out['sessions_old'] if o['id'] == s['id'])['requests']]
    post = [q for t in turns if t['phase'] == 'new' for q in t['provider']]
    infos = [info for info, _ in record]
    first_new_i = sum(len(t['provider']) for t in turns if t['phase'] == 'old')
    last_old, first_new = infos[first_new_i - 1], infos[first_new_i]

    def prefix_reused(x, y):
        # Same rule as messages-session-fold.py continuity: the previous request's cached prefix through its last
        # message checkpoint must be a byte-identical prefix of the next one (parsed components, not an observed hit).
        k = x['last_msg_checkpoint']
        lcp = next((i for i, (p, q) in enumerate(zip(x['msg_hashes'], y['msg_hashes'])) if p != q), min(len(x['msg_hashes']), len(y['msg_hashes'])))
        return x['system'] == y['system'] and x['tools'] == y['tools'] and k is not None and lcp > k
    verdict = {'identity': a.identity, 'sessions_old': [(s['id'], s['foldCount'], s['contextWindow']) for s in out['sessions_old']],
               'sessions_after_swap': [(s['id'], s['foldCount'], s['contextWindow'], s['upstreamOrigin']) for s in new_rows],
               'same_session': len(new_rows) == 1 and new_rows[0]['id'] in old_ids,
               'fold_kept': all(q['summary_present'] and not q['needle_present'] for q in post),
               'swap_prefix_reused': prefix_reused(last_old, first_new),
               'post_swap_models': sorted({q['model'] for q in post}), 'x_bili_session_new': sorted({t['x_bili_session'] or '' for t in turns if t['phase'] == 'new'}),
               'run_dir': str(tmp)}
    print(json.dumps(verdict))
    if not a.keep: shutil.rmtree(tmp, ignore_errors=True)
    # Pass = the provider sees the folded history and the cached prefix carries across the swap. A new Bili session id
    # alone (stats split in the UI) is reported, not failed.
    return 0 if verdict['fold_kept'] and verdict['swap_prefix_reused'] else 3


ap = argparse.ArgumentParser()
ap.add_argument('--identity', choices=tuple(IDENTITY), required=True); ap.add_argument('--host', required=True); ap.add_argument('--bili', required=True)
ap.add_argument('--config', required=True); ap.add_argument('--old-plugin-dir', required=True); ap.add_argument('--new-plugin-dir', required=True)
ap.add_argument('--model', default='claude-opus-5-5'); ap.add_argument('--scratch', default=tempfile.gettempdir()); ap.add_argument('--out', required=True); ap.add_argument('--keep', action='store_true')
ap.add_argument('--restart', choices=('both', 'host', 'reload'), default='reload',
                help="'reload': Bili stays up and hot-reloads the callback entry (POST /__bili/config/reload); 'host': no Bili change; 'both': Bili restarts too")
raise SystemExit(main(ap.parse_args()))
