# -*- coding: utf-8 -*-
import subprocess, sys, os
BASE = os.path.dirname(os.path.abspath(__file__))
pyw = os.path.join(os.path.dirname(sys.executable), "pythonw.exe")
if not os.path.exists(pyw):
    pyw = sys.executable
log = open(os.path.join(BASE, "media_server.log"), "a", encoding="utf-8", buffering=1)
DETACHED = 0x00000008 | 0x00000200  # DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP
p = subprocess.Popen([pyw, "-X", "utf8", os.path.join(BASE, "media_server.py"), "--port", "8799"],
                     cwd=BASE, stdin=subprocess.DEVNULL, stdout=log, stderr=log,
                     creationflags=DETACHED, close_fds=True)
print(p.pid)
