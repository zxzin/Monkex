"""Cold-start the packaged WorkBuddy observer with an isolated empty profile."""
import argparse
import json
import os
from pathlib import Path
import socket
import subprocess
import tempfile
import time
import urllib.error
import urllib.request


def main():
    parser=argparse.ArgumentParser()
    parser.add_argument("binary",type=Path)
    parser.add_argument("web",type=Path)
    args=parser.parse_args()
    with socket.socket() as stream:
        stream.bind(("127.0.0.1",0))
        port=stream.getsockname()[1]
    with tempfile.TemporaryDirectory(prefix="monkex-workbuddy-empty-") as temporary:
        env=dict(os.environ,WORKBUDDY_CONFIG_DIR=temporary,MONKEX_DATA_DIR=temporary,MONKEX_STATIC_ROOT=str(args.web.resolve()))
        child=subprocess.Popen([str(args.binary.resolve()),"--provider","workbuddy","--port",str(port)],env=env,stdout=subprocess.DEVNULL,stderr=subprocess.PIPE)
        base=f"http://127.0.0.1:{port}"
        try:
            for _ in range(200):
                if child.poll() is not None:
                    raise AssertionError("Packaged WorkBuddy backend exited")
                try:
                    health=json.load(urllib.request.urlopen(base+"/api/health",timeout=1))
                    break
                except (OSError,urllib.error.URLError):
                    time.sleep(.1)
            else:
                raise AssertionError("WorkBuddy backend did not start")
            assert health["execution_mode"]=="workbuddy_observer" and health["app_server"]=="offline"
            feed=json.load(urllib.request.urlopen(base+"/api/threads",timeout=2))
            assert feed["threads"]==[] and feed["error"] and feed["provider"]["id"]=="workbuddy"
            body=urllib.request.urlopen(base).read()
            assert b"window.MONKEX_PROVIDER=" in body and b'"id": "workbuddy"' in body
            head=urllib.request.urlopen(urllib.request.Request(base,method="HEAD"))
            assert int(head.headers["Content-Length"])==len(body)
            assert json.load(urllib.request.urlopen(base+"/api/diagnostics"))["score"]["value"] is None
            for origin in ["https://untrusted.example","http://127.0.0.1:8766"]:
                try:
                    urllib.request.urlopen(urllib.request.Request(base+"/api/threads",headers={"Origin":origin}))
                    raise AssertionError("Foreign origin accepted")
                except urllib.error.HTTPError as error:
                    assert error.code==403
            print("PASS: packaged WorkBuddy profile, empty-source guidance, unknown score, injected identity, matching HEAD, cross-profile origin rejection")
        finally:
            child.terminate()
            try:
                child.wait(timeout=5)
            except subprocess.TimeoutExpired:
                child.kill()
                child.wait(timeout=5)
            child.stderr.close()


if __name__=="__main__":
    main()
