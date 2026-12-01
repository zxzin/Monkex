"""Isolated WorkBuddy UI fixture. Synthetic metadata and no external navigation."""
import argparse
from http.server import ThreadingHTTPServer
import json
import sys
import time
from pathlib import Path
from urllib.parse import parse_qs, urlparse

sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
from scripts.work_twin_shell import ShellRequestHandler, ShellHTTPServer
from twin_shell.orchestrator import EventHub
from twin_shell.workbuddy import WorkBuddyShell


def snapshot(scene="dense",read=False):
    now=time.time()
    def task(identity,name,status,count,unread=False):
        return {"id":identity,"provider":"workbuddy","name":name,"summary":"演示项目","cwd":"/demo/studio","project_label":"演示项目",
                "status":status,"unread":unread and not read,"updated_at":now-120,"pending_result_version":"demo-result" if unread else None,
                "usage_frequency":{"source":"workbuddy_run","window_days":7,"run_count":count,"weighted_score":count*3,"active_days":1,
                                   "last_run_at":now-600,"available":True,"complete":True,"observed_at":now},
                "runtime":{"phase":"tool","pending_tools":1,"activity_at":now-5,"observation_available":True}}
    rows=[task("demo-unread","整理新品发布素材","result_ready",8,True),task("demo-tool","制作互动产品手册","running",12),
          task("demo-question","确认下一步设计方案","running",4),task("demo-read","每周项目复盘","result_ready",18),
          task("demo-failed","核对文档导出结果","failed",2)]
    rows[2].update(latest_turn_id="demo-turn",input_request={"pending":True,"available":True,"turn_id":"demo-turn","observed_at":now,
                                                          "count":1,"target":{"turn_id":"demo-turn","question_id":"demo-question"}})
    rows[2]["runtime"].update(phase="waiting_user",pending_tools=0)
    if scene=="empty":
        rows=[]
    if scene=="offline":
        rows[1].update(status="unknown",last_observed_status="running",sync_pending=True)
        rows[2]["input_request"]["available"]=False
    return {"provider":WorkBuddyShell.provider,"observed_at":now,"threads":rows,"health":{"app_server":"offline" if scene=="offline" else "online","usage":{}},
            "weekly_harvest":{"count":1 if read else 0},"coverage":{"external_runtime":"workbuddy_local_metadata"},
            "error":"WorkBuddy 本地记录暂不可读" if scene=="offline" else ""}


class FixtureShell:
    provider=WorkBuddyShell.provider
    events=EventHub()


class Handler(ShellRequestHandler):
    def do_GET(self):
        path=urlparse(self.path).path
        if path.startswith("/api/") and path!="/api/events":
            if not self._local_request():
                return
            scene=parse_qs(urlparse(self.headers.get("Referer","")).query).get("scenario",["dense"])[0]
            if path=="/api/health":
                self._json({"execution_mode":"workbuddy_observer","app_server":"online","provider":WorkBuddyShell.provider})
            else:
                self._json(snapshot(scene,getattr(self.server,"read",False)))
        else:
            super().do_GET()

    def do_POST(self):
        if not self._local_request(write=True):
            return
        payload=self._body()
        if self.path.endswith("/ack"):
            self.server.read=True
        if self.path=="/api/refresh":
            self._json(snapshot(read=getattr(self.server,"read",False)))
        else:
            self._json({"ok":True,"weekly_harvest":{"count":1}})

    def _static_body(self,candidate):
        body=super()._static_body(candidate)
        if candidate.name=="index.html":
            body=body.replace(b"<body>","<body><span style=\"position:fixed;right:8px;bottom:8px;font:11px system-ui;color:#526b57\">演示数据 / Demo</span>".encode(),1)
        return body


if __name__=="__main__":
    parser=argparse.ArgumentParser()
    parser.add_argument("--port",type=int,default=8787)
    args=parser.parse_args()
    server=ThreadingHTTPServer(("127.0.0.1",args.port),Handler)
    server.shell=FixtureShell()
    server.verbose=False
    server.daemon_threads=True
    print(f"Synthetic WorkBuddy preview: http://127.0.0.1:{args.port}/",flush=True)
    server.serve_forever()
