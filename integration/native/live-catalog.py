"""Verify live aliases and routing with a disposable host, real Bili, and loopback provider.

python3 integration/native/live-catalog.py HOST_BIN PLUGIN_DIR BILI_PACKAGE
"""
import contextlib
import http.server
import json
import os
from pathlib import Path
import socket
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.request


def port():
    with socket.socket() as sock:
        sock.bind(('127.0.0.1', 0))
        return sock.getsockname()[1]


def request(url, payload=None):
    req = urllib.request.Request(url, data=json.dumps(payload).encode() if payload else None,
                                 headers={'Authorization': 'Bearer fixture-client', 'Content-Type': 'application/json'})
    try:
        with urllib.request.urlopen(req, timeout=12) as reply:
            return json.load(reply)
    except urllib.error.HTTPError as exc:
        raise RuntimeError(f'{exc.code}: {exc.read().decode()}') from exc


def wait(check):
    end = time.monotonic() + 15
    while True:
        try:
            if check():
                return
        except urllib.error.URLError:
            pass  # The child may not be listening yet.
        if time.monotonic() >= end:
            raise TimeoutError('fixture condition not reached')
        time.sleep(0.1)


def main(host_bin, plugin_dir, bili_package):
    observed = []

    class Provider(http.server.BaseHTTPRequestHandler):
        def do_POST(self):
            body = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
            observed.append((self.path, body['model']))
            self.send_response(200)
            self.send_header('Content-Type', 'application/json')
            self.end_headers()
            self.wfile.write(json.dumps({'id': 'chatcmpl-fixture', 'model': body['model'], 'object': 'chat.completion',
                'choices': [{'index': 0, 'message': {'role': 'assistant', 'content': 'catalog fixture OK'},
                             'finish_reason': 'stop'}]}).encode())

    with tempfile.TemporaryDirectory() as directory, contextlib.ExitStack() as stack:
        root = Path(directory)
        env = {'PATH': os.environ['PATH'], 'HOME': directory, 'XDG_STATE_HOME': str(root/'state'),
               'XDG_CACHE_HOME': str(root/'cache'), 'XDG_CONFIG_HOME': str(root/'config'), 'XDG_DATA_HOME': str(root/'data')}
        provider = stack.enter_context(http.server.ThreadingHTTPServer(('127.0.0.1', 0), Provider))
        threading.Thread(target=provider.serve_forever, daemon=True).start()
        stack.callback(provider.shutdown)
        def launch(args, output=None, **extra):
            child = stack.enter_context(subprocess.Popen(args, cwd=root, env={**env, **extra}, stdout=output,
                                                         stderr=subprocess.STDOUT if output else None))
            stack.callback(child.terminate)

        sp = port()
        sidecar = f'http://127.0.0.1:{sp}'
        launch(['node', str(bili_package/'dist/index.js'), 'start', '--port', str(sp), '--no-auto-update'],
               ACP_HOST='127.0.0.1', BILI_RELEASE_NOTES_CHECK='0', BILI_ADVISORY_CHECK='0')
        wait(lambda: request(sidecar+'/__bili/health'))
        auth = root/'auth'
        auth.mkdir()
        (auth/'bili.json').write_text(json.dumps({'type': 'bili-executor', 'email': 'fixture@example.invalid'}))
        hp = port()
        host = f'http://127.0.0.1:{hp}/v1'
        config = root/'host.yaml'
        config.write_text(json.dumps({'config-version': 8, 'server': {'host': '127.0.0.1', 'port': hp, 'discovery': {'enabled': False}},
            'management': {'disable-control-panel': True}, 'oauth': {'auth-dir': str(auth)}, 'access': {'api-keys': ['fixture-client']},
            'plugins': {'enabled': True, 'dir': str(plugin_dir), 'configs': {'bili-executor': {'enabled': True}}}}))
        host_log = root/'host.log'
        launch([host_bin, '-local-model', '-config', config], output=stack.enter_context(host_log.open('w')), BILI_SIDECAR_URL=sidecar,
               BILI_CALLER_SCOPE='4bc4225375004b0b779a820c24e3452a714cb86940ee61ae3b76182b97f25b1c')
        def ids():
            return [entry['id'] for entry in request(host+'/models')['data']]
        wait(lambda: 'file watcher started' in host_log.read_text())
        model = 'kimi-k3'
        alias = 'bc/'+model
        assert model not in ids() and alias not in ids()
        credential = auth/'kimi.json'
        credential.write_text(json.dumps({'type': 'kimi', 'access_token': 'fixture-upstream',
            'base_url': f'http://127.0.0.1:{provider.server_port}/v1'}))
        wait(lambda: model in ids())
        def check_pairs(current):
            plain = {item for item in current if not item.startswith('bc/')}
            aliases = sorted(item for item in current if item.startswith('bc/'))
            assert aliases == sorted('bc/'+item for item in plain), current
        check_pairs(ids())
        # Check removal before a turn can persist updated credential state.
        credential_data = credential.read_bytes()
        credential.write_text(json.dumps({**json.loads(credential_data), 'disabled': True}))
        wait(lambda: model not in ids())
        assert alias not in ids()
        credential.write_bytes(credential_data)
        wait(lambda: model in ids())
        check_pairs(ids())
        log = root/'state/billion-context/bili.log'
        def forwards():
            return sum('forward POST' in line and '/v1/chat/completions' in line for line in log.read_text().splitlines())
        for selected in [alias, model]:
            before = forwards()
            observed.clear()
            reply = request(host+'/chat/completions', {'model': selected, 'messages': [{'role': 'user', 'content': 'Hello'}]})
            assert reply['choices'][0]['message']['content'] == 'catalog fixture OK', reply
            # CLIProxyAPI's Kimi executor sends host ID kimi-k3 as k3 on both routes.
            assert observed == [('/v1/chat/completions', 'k3')], observed
            assert forwards() - before == int(selected == alias)
        print(f'PASS: hot add/remove {alias}; provider received k3 on both routes, Bili forwards 1/0')


if __name__ == '__main__':
    main(*(Path(arg).resolve() for arg in sys.argv[1:]))
