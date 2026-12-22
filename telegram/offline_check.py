#!/usr/bin/python3
"""Exercise the bridge with a fake Telegram and a fake Codor. No network, no processes, no real settings."""
import importlib.util
import io
import json
import os
from pathlib import Path
import sys
import tempfile
import time
from types import SimpleNamespace


def denied(event, args):
    if event in {"socket.connect", "socket.getaddrinfo", "subprocess.Popen", "os.system"}:
        raise AssertionError("External I/O forbidden: " + event)


class End(Exception):
    pass


os.umask(0o077)
CHAT, SECRET, FAKE_TOKEN = 4242, "offline_only_123456", "1:" + "x" * 8
sys.dont_write_bytecode = True
spec = importlib.util.spec_from_file_location("bridge", Path(__file__).with_name("bridge.py"))
b = importlib.util.module_from_spec(spec)
spec.loader.exec_module(b)
batch, sent, posts = [], [], []


class Session:
    def post(self, url, data=None, files=None, timeout=None, allow_redirects=True, headers=None):
        assert not allow_redirects and self.trust_env is False
        op = url.rsplit("/", 1)[1]
        if op == "getWebhookInfo":
            result = {"url": ""}
        elif op == "getUpdates":
            if not batch:
                raise End()
            result = batch.pop(0)
        elif op == "sendChatAction":
            result = True
        else:
            sent.append(op)
            result = {"chat": {"id": CHAT}, "message_id": len(sent)}
        return SimpleNamespace(status_code=200, json=lambda: {"ok": True, "result": result})

    def close(self):
        pass


def codor(args, **kw):
    assert not kw.get("shell") and not any(k.startswith("CODOR") for k in kw["env"])
    posts.append(args[1:])
    return SimpleNamespace(returncode=0, stdout=b"posted #7" if args[1] == "post" else b"")


def message(n, text):
    return {"update_id": n, "message": {"date": int(time.time()), "text": text,
            "chat": {"id": CHAT, "type": "private"}, "from": {"id": CHAT, "is_bot": False}}}


def listen(db):
    try:
        b.listen(db)
    except End:
        return
    raise AssertionError("the listener stopped on its own")


with tempfile.TemporaryDirectory() as tmp:
    home, project = Path(tmp) / "home", Path(tmp) / "project"
    (project / ".night-shift").mkdir(parents=True)
    (project / ".night-shift/config.json").write_text(json.dumps(
        {"project": "demo", "channel": "demo-channel", "director": "lead", "owner": "pat", "parts": []}))
    config = home / ".config/night-shift/demo"
    config.mkdir(parents=True, mode=0o700)
    (config / "telegram.json").write_text(json.dumps({"token": FAKE_TOKEN, "codor": "/fake/codor"}))
    (config / "pair").write_text(SECRET + "\n")
    os.utime(config / "pair", (time.time() - 60,) * 2)
    b.HOME = home
    b.configure(project)
    sys.addaudithook(denied)
    b.requests.Session = Session
    b.subprocess.run = codor
    db = b.database()

    batch.extend([[message(1, "/start " + SECRET)], [message(2, "hello @someone")]])
    listen(db)
    time.sleep(0.5)
    assert (config / "chat").read_text().strip() == str(CHAT)
    print("Pairing works: the one-time /start line binds the chat.")
    assert [p[:3] for p in posts] == [["post", "--channel", "demo-channel"]], posts
    assert posts[0][3] == "@lead Telegram update 2:\nhello [at]someone", posts[0][3]
    print("A reply is posted once to the director, with other mentions defused.")

    reply = b"#9 @pat chat @lead Telegram update 2:\nhello"
    b.subprocess.run = lambda a, **kw: SimpleNamespace(returncode=0, stdout=reply)
    assert b.posted(2) is True
    b.subprocess.run = lambda a, **kw: SimpleNamespace(returncode=0, stdout=b"#9 @agent chat quoting Telegram update 2:")
    assert b.posted(2) is False
    b.subprocess.run = codor
    print("A lost receipt is checked against the owner's own post before any repost.")

    (project / "artifacts").mkdir()
    (project / "artifacts/a.png").write_bytes(b"\x89PNG\r\n\x1a\n" + b"0" * 32)
    (project / "secret.png").write_bytes(b"\x89PNG\r\n\x1a\n" + b"0" * 32)
    before = len(sent)
    b.send(db, ["--photo", str(project / "artifacts/a.png")], io.BytesIO(b"a picture"), bot=b.Bot())
    assert sent[before:].count("sendPhoto") == 1, sent  # the queued "Connected" text may leave here too
    print("A picture inside the evidence folder is sent.")
    try:
        b.send(db, ["--photo", str(project / "secret.png")], io.BytesIO(b"no"), bot=b.Bot())
    except (b.Refuse, ValueError):
        print("A file outside the evidence folder is refused.")
    else:
        raise AssertionError("outside file was accepted")
    (project / ".night-shift/config.json").write_text(json.dumps(
        {"project": "demo", "channel": "c", "director": "d", "owner": "o", "evidence": ".."}))
    try:
        b.configure(project)
    except b.Refuse:
        print("A settings file cannot point the evidence folder outside the project.")
    else:
        raise AssertionError("evidence folder escaped the project")
    print("Bridge offline check passed.")
