#!/usr/bin/python3
"""Private Telegram relay between one person and the director of a Codor channel.

  bridge.py --project DIR listen | status | send [--photo PATH | --video PATH] | retry ID | confirm ID

Run one listener per bot. Names come from DIR/.night-shift/config.json; the token stays in
~/.config/night-shift/<project>/telegram.json, readable only by its owner.
"""
from collections import deque
import fcntl
import hashlib
import hmac
import json
import logging
import os
from pathlib import Path
import re
import sqlite3
import stat
import subprocess
import sys
import tempfile
import threading
import time

import requests
from urllib3.exceptions import ConnectTimeoutError, NewConnectionError
from urllib3.filepost import encode_multipart_formdata

HOME = Path.home()
# Set by configure(); the placeholders keep imports side-effect free.
PROJECT = CONFIG = STATE = EVIDENCE = CODOR = SPEECH = Path("/nonexistent")
CHANNEL = DIRECTOR = OWNER = ""
VOICE = False
CODOR_PATH = "/usr/local/bin:/usr/bin:/bin"
ACK = ""
NAME = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,63}")
# Inbound delivery. A post that gave no receipt is looked up before any repost.
# Under load both codor post and codor search fail often ("connection timed out").
POST_TIMEOUTS = (30, 60, 90)   # seconds by attempt; the last one repeats
ATTEMPTS = 6                   # posts per message, then the owner is told
OUTBOUND_ATTEMPTS = 4          # cut-off uploads requeue up to this many tries, then fail
LOOKUP_TIMEOUT = 30            # a channel read has taken about 11 s
GRACE = 10                     # let an unreceipted post land before looking
REPOST = 5                     # doubles after each attempt found absent
RECHECK = 10                   # doubles after each failed lookup, up to 60 s
BLIND = 8                      # failed lookups (about 8 min) before the owner is told
NEVER = 1 << 40                # "due" of a message that has been given up
unread = {}                    # job -> failed lookups since this listener began
out_retries = {}               # job -> offline/429 outbound retries (do not consume cut-off limit)


class Refuse(Exception):
    """Only constant, non-sensitive reasons may be displayed."""


def check(ok, why="Private configuration or state invalid"):
    if not ok:
        raise Refuse(why)


def private(path, directory=False):
    s = path.lstat()
    check(s.st_uid == os.getuid() and not s.st_mode & 0o077)
    check(stat.S_ISDIR(s.st_mode) if directory else stat.S_ISREG(s.st_mode) and s.st_nlink == 1)
    return s


def configure(project):
    """Read the project's settings and the private file. Nothing here prints a secret."""
    global PROJECT, CONFIG, STATE, EVIDENCE, CODOR, SPEECH, CHANNEL, DIRECTOR, OWNER, VOICE, CODOR_PATH, ACK
    PROJECT = Path(project).resolve()
    try:
        shared = json.loads((PROJECT / ".night-shift/config.json").read_text(encoding="utf-8"))
        name, CHANNEL, DIRECTOR, OWNER = (shared[k] for k in ("project", "channel", "director", "owner"))
    except (OSError, ValueError, KeyError, TypeError):
        raise Refuse("Project settings missing or incomplete: .night-shift/config.json") from None
    check(all(isinstance(v, str) and NAME.fullmatch(v) for v in (name, CHANNEL, DIRECTOR, OWNER)),
          "Project settings: project, channel, director and owner must be plain names")
    CONFIG = HOME / ".config/night-shift" / name
    STATE = HOME / ".local/state/night-shift" / name / "telegram"
    EVIDENCE = (PROJECT / str(shared.get("evidence", "artifacts"))).resolve()
    # Anyone who can edit the project can edit this file, so it may not widen what can be sent.
    check(PROJECT in EVIDENCE.parents, "Project settings: the evidence folder must be inside the project")
    secret = private_settings()
    CODOR = Path(secret.get("codor") or HOME / ".local/bin/codor")
    CODOR_PATH = secret.get("path") or CODOR_PATH
    VOICE = secret.get("voice") is True
    SPEECH = HOME / ".local/share/night-shift" / name / "speech/bin/python"
    ACK = "Connected to %s. Send a text message to reply." % DIRECTOR


def private_settings():
    path = CONFIG / "telegram.json"
    if not path.exists():
        return {}
    private(path)
    try:
        value = json.loads(path.read_text(encoding="utf-8"))
    except ValueError:
        raise Refuse("Private Telegram settings are not valid JSON") from None
    check(isinstance(value, dict))
    return value


def setting(path):
    private(path)
    return path.read_text(encoding="ascii").rstrip("\r\n")


def atomic(path, value, create=False):
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as f:
        tmp = Path(f.name)
        f.write((str(value) + "\n").encode("ascii"))
        f.flush()
        os.fsync(f.fileno())
    try:
        if create:
            os.link(tmp, path)  # never overwrite a manual pairing
        else:
            tmp.replace(path)
    finally:
        tmp.unlink(missing_ok=True)
    fd = os.open(path.parent, os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def lock(name):
    f = (STATE / name).open("a")
    try:
        fcntl.flock(f, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        f.close()
        return None
    return f


def database():
    STATE.mkdir(mode=0o700, parents=True, exist_ok=True)
    private(STATE, True)
    db = sqlite3.connect(STATE / "queue.sqlite", timeout=10)
    db.execute("""CREATE TABLE IF NOT EXISTS jobs (
      id INTEGER PRIMARY KEY, key TEXT UNIQUE, kind TEXT, body TEXT, media BLOB,
      status TEXT DEFAULT 'queued', due INTEGER DEFAULT 0, tries INTEGER DEFAULT 0)""")
    db.execute("CREATE TABLE IF NOT EXISTS binding (id INTEGER PRIMARY KEY CHECK(id=1), chat INTEGER)")
    return db


def paired(db):
    path = CONFIG / "chat"
    row = db.execute("SELECT chat FROM binding").fetchone()
    if not path.exists():
        check(not row)
        return None
    private(CONFIG, True)
    raw = setting(path)
    check(re.fullmatch(r"[1-9][0-9]{0,15}", raw))
    with db:
        db.execute("INSERT OR IGNORE INTO binding VALUES(1, ?)", (int(raw),))
        check(db.execute("SELECT chat FROM binding").fetchone() == (int(raw),), "Pairing mismatch")
    return int(raw)


def enqueue(db, key, kind, body, media=None, status="queued"):
    with db:
        db.execute("INSERT OR IGNORE INTO jobs(key,kind,body,media,status) VALUES(?,?,?,?,?)",
                   (key, kind, body, media, status))
    return db.execute("SELECT id FROM jobs WHERE key=?", (key,)).fetchone()[0]


def connect(db):
    chat = paired(db)
    if chat:
        (CONFIG / "pair").unlink(missing_ok=True)
        enqueue(db, "ack", "text", ACK)
    return chat


def offset():
    path = STATE / "offset"
    raw = setting(path) if path.exists() else "0"
    check(re.fullmatch(r"[0-9]{1,16}", raw))
    return int(raw)


def ingest(db, update, typing=None):
    uid = update.get("update_id")
    check(type(uid) is int and uid >= 0, "Invalid update sequence")
    if uid < offset():
        return
    m = update.get("message") or {}
    sender, chat, text = m.get("from", {}), m.get("chat", {}), m.get("text")
    cid = chat.get("id")
    if (chat.get("type") == "private" and type(cid) is int and cid > 0 and
            type(sender.get("id")) is int and sender["id"] == cid and sender.get("is_bot") is False and
            not any(k in m for k in ("forward_origin", "forward_date", "via_bot", "sender_chat", "business_connection_id"))):
        bound = paired(db)
        text = text if isinstance(text, str) and "\0" not in text else ""
        if not bound and text.startswith("/start ") and (CONFIG / "pair").exists():
            pair = CONFIG / "pair"
            stamp = m.get("date", 0)
            secret = setting(pair)
            if (type(stamp) is int and int(private(pair).st_mtime) <= stamp <= time.time()+30 and
                    re.fullmatch(r"[a-zA-Z0-9_-]{16,64}", secret) and
                    hmac.compare_digest(text.encode(), ("/start " + secret).encode())):
                atomic(CONFIG / "chat", cid, create=True)
                connect(db)
        elif bound == cid:
            job = None
            if text.strip() and not text.lstrip().startswith("/"):
                job = enqueue(db, "update:" + str(uid), "reply", text.replace("@", "[at]"))
            elif not text:
                try:
                    job = attachment(db, uid, m)
                except (ValueError, TypeError, KeyError, AttributeError):
                    enqueue(db, "reject:"+str(uid), "text", "Attachment metadata invalid; please resend.")
            if typing and job:
                typing.accept(job, m.get("date"))
    # An accepted reply is durable and deduplicated before Telegram can forget it.
    atomic(STATE / "offset", uid + 1)


class Retry(Exception):
    def __init__(self, delay=0):
        self.delay = delay


class PartialSend(Retry):
    """Raised only when an upload stops before its full multipart body was handed to the socket."""


class UploadCutOff(Exception):
    pass


def never_connected(exc):
    """True only when requests/urllib3 failed before establishing a TCP connection (DNS, refused, unreachable, connect timeout)."""
    seen = set()
    stack = [exc]
    while stack:
        cur = stack.pop()
        if cur is None or id(cur) in seen:
            continue
        seen.add(id(cur))
        if isinstance(cur, (requests.ConnectTimeout, ConnectTimeoutError, NewConnectionError)):
            return True
        reason = getattr(cur, "reason", None)
        if isinstance(reason, BaseException):
            stack.append(reason)
        for arg in getattr(cur, "args", ()):
            if isinstance(arg, BaseException):
                stack.append(arg)
        for nxt in (cur.__cause__, cur.__context__):
            if isinstance(nxt, BaseException):
                stack.append(nxt)
    return False


def film_shape(media):
    """TG08: width, height and length for sendVideo. Without them Telegram guesses, and big films show squashed. {} if unreadable."""
    try:
        with tempfile.NamedTemporaryFile(suffix=".mp4") as f:
            f.write(media)
            f.flush()
            out = subprocess.run(["ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries",
                                  "stream=width,height:format=duration", "-of", "json", f.name],
                                 capture_output=True, timeout=20, check=True).stdout
        info = json.loads(out)
        w, h = int(info["streams"][0]["width"]), int(info["streams"][0]["height"])
        return {"width": w, "height": h, "duration": max(1, round(float(info["format"]["duration"]))), "supports_streaming": "true"}
    except (OSError, subprocess.SubprocessError, ValueError, KeyError, IndexError):
        return {}


def upload_timeout(size):
    """Return (send_seconds, read_seconds) sized for the payload, keeping TG06a's (150, 90) floor."""
    return (max(150, min(600, 30 + size // 100_000)),
            max(90, min(180, 60 + size // 500_000)))


class _UploadBody:
    """Fixed-length streaming body that tracks how much was handed to the socket and bounds total send time."""
    def __init__(self, payload, send_timeout):
        self._buf = memoryview(payload)
        self.total = len(payload)
        self.pos = 0
        self.deadline = time.monotonic() + send_timeout

    def __len__(self):
        return self.total

    def read(self, size=-1):
        if self.pos >= self.total:
            return b""
        if time.monotonic() > self.deadline:
            raise UploadCutOff()
        end = self.total if size is None or size < 0 else min(self.total, self.pos + size)
        chunk = bytes(self._buf[self.pos:end])
        self.pos = end
        return chunk


class Bot:
    def __init__(self):
        private(CONFIG, True)
        token = private_settings().get("token", "")
        check(isinstance(token, str) and re.fullmatch(r"[0-9]+:[A-Za-z0-9_-]+", token),
              "No bot token yet; run the Telegram set-token script in your own terminal")
        self.endpoint = "https://api.telegram.org/bot" + token + "/"
        self.download = "https://api.telegram.org/file/bot" + token + "/"
        self.session = requests.Session()
        self.session.trust_env = False

    def request(self, method, data, files=None):
        upload = None
        try:
            if files:
                fields = [(k, str(v)) for k, v in (data or {}).items()]
                fields.extend(files.items())
                payload, content_type = encode_multipart_formdata(fields)
                send_secs, read_secs = upload_timeout(len(payload))
                upload = _UploadBody(payload, send_secs)
                timeout = (min(30, send_secs), read_secs)
                response = self.session.post(self.endpoint + method, data=upload,
                                             headers={"Content-Type": content_type},
                                             timeout=timeout, allow_redirects=False)
            else:
                timeout = (1.5, 2) if method == "sendChatAction" else (6, 40)
                response = self.session.post(self.endpoint + method, data=data,
                                             timeout=timeout, allow_redirects=False)
        except (requests.RequestException, UploadCutOff) as exc:
            if upload is not None and upload.pos == 0:
                self.session.close()
                raise Retry() from None
            if upload is not None and upload.pos < upload.total:
                self.session.close()
                raise PartialSend() from None
            if never_connected(exc):
                raise Retry() from None
            raise
        result = response.json()
        if result.get("ok") is True and response.status_code == 200:
            return result["result"]
        code = result.get("error_code")
        if result.get("ok") is False and code == 429:
            raise Retry(max(1, int(result.get("parameters", {}).get("retry_after", 30))))
        if code == 409:
            raise Refuse("Polling conflict; check webhook or other listener")
        raise ValueError("API request not confirmed")

    def deliver(self, cid, kind, body, media):
        if kind == "text":
            return self.request("sendMessage", {"chat_id": cid, "text": body})
        shape = film_shape(media) if kind == "video" else {}
        receipt = self.request("sendPhoto" if kind == "photo" else "sendVideo", {"chat_id": cid, "caption": body, **shape},
                               {kind: ("evidence."+extension(kind, media), media)})
        if kind == "video":
            seen = receipt.get("video") or {}
            print("Film sent as %s, Telegram shows %sx%s" % (shape or "unknown shape", seen.get("width"), seen.get("height")), file=sys.stderr, flush=True)
        return receipt


LIMIT = 20_000_000
FORMATS = {"voice":"ogg", "audio":"bin", "photo":"jpg", "video":"mp4",
           "video_note":"mp4", "animation":"mp4", "document":"bin"}
SUFFIXES = set("pdf png jpg jpeg gif webp txt csv md doc docx ppt pptx xls xlsx ogg opus mp3 m4a wav flac mp4 mov webm".split())


def attachment(db, uid, message):
    for kind, suffix in FORMATS.items():  # animation can also include a document
        if kind not in message:
            continue
        item = message[kind]
        if kind == "photo":
            item = max(item, key=lambda p:(p["width"]*p["height"],p.get("file_size",0)))
        ext = Path(item.get("file_name","")).suffix[1:].lower()
        if not isinstance(item["file_id"],str) or not 0 < len(item["file_id"]) < 4096:
            raise ValueError()
        meta = {"kind":kind, "file":item["file_id"], "size":item.get("file_size",0),
                "duration":item.get("duration",0), "ext":ext if ext in SUFFIXES else suffix}
        caption = (message.get("caption") or "").replace("\0","")[:1024]
        key = "update:" + str(uid)
        if db.execute("SELECT count(*) FROM jobs WHERE status='fetch'").fetchone()[0] >= 32:
            return enqueue(db, "reject:"+str(uid), "text", "Attachment queue full. Please send it later.")
        return enqueue(db, key, "reply", caption, json.dumps(meta), "fetch")


class Rejected(Exception):
    pass


def bounded(size):
    if not 0 <= size <= LIMIT:
        raise Rejected("Attachment exceeds the 20 MB limit. Please send a smaller file.")


def download(bot, key, item):
    inbox = STATE/"inbox"
    inbox.mkdir(mode=0o700, exist_ok=True)
    private(inbox, True)
    uid = int(key.split(":")[1])
    target = inbox / f"u{uid}-{item['kind']}.{item['ext']}"
    bounded(item["size"])
    if target.exists():
        bounded(private(target).st_size)
        return target
    entries = list(inbox.iterdir())
    if len(entries) >= 128 or sum(f.lstat().st_size for f in entries)+LIMIT > 512_000_000:
        raise Rejected("The private inbox is full. Ask the operator to free space before resending.")
    info = bot.request("getFile", {"file_id":item["file"]})
    expected = info.get("file_size",0) or item["size"]
    bounded(expected)
    path = info["file_path"]
    if not re.fullmatch(r"[A-Za-z0-9_-]+(?:/[A-Za-z0-9_-]+)*\.[a-zA-Z0-9]{1,8}",path):
        raise Rejected("Telegram returned an unsupported file path. Please resend as a file.")
    with bot.session.get(bot.download+path, allow_redirects=False, stream=True, timeout=(5,12)) as r:
        if r.status_code != 200:
            raise Retry()
        bounded(int(r.headers.get("Content-Length",0)))
        deadline = time.monotonic()+65
        with tempfile.NamedTemporaryFile(dir=inbox, delete=False) as f:
            tmp = Path(f.name)
            try:
                for chunk in r.iter_content(65536):
                    bounded(f.tell()+len(chunk))
                    if time.monotonic() > deadline:
                        raise Retry()
                    f.write(chunk)
                if not f.tell() or (expected and f.tell()!=expected):
                    raise Retry()
                f.flush()
                os.fsync(f.fileno())
                tmp.replace(target)
            finally:
                tmp.unlink(missing_ok=True)
    return target


DECODE = """
import json, resource, sys, io
resource.setrlimit(resource.RLIMIT_CPU, (60,60))
resource.setrlimit(resource.RLIMIT_AS, (3<<30,3<<30))
import av, numpy as np
from faster_whisper import WhisperModel
raw = sys.stdin.buffer.read(20000001)
kind = next((fmt for sig,fmt in [(b'OggS','ogg'),(b'fLaC','flac'),(b'RIFF','wav'),(b'ID3','mp3')]
             if raw.startswith(sig)),None)
if raw[4:8]==b'ftyp': kind='mov'
if raw.startswith(bytes([255])): kind='mp3'
if not kind: sys.exit(2)
audio = []
length = 0
with av.open(io.BytesIO(raw), format=kind, options={'protocol_whitelist':'pipe'}) as src:
    resample = av.AudioResampler(format='s16',layout='mono',rate=16000)
    for frame in src.decode(audio=0):
        for block in resample.resample(frame):
            length += block.samples
            if length>120*16000: sys.exit(2)
            audio.append(block.to_ndarray().ravel())
model = WhisperModel('base.en',local_files_only=True,device='cpu',compute_type='int8',cpu_threads=3)
segments,_ = model.transcribe(np.concatenate(audio).astype(np.float32)/32768.,language='en',beam_size=1)
print(json.dumps(' '.join(s.text.strip() for s in segments)[:4000]))
"""


def transcript(path):
    if not VOICE:
        return "\nVoice transcription is off; review audio manually."
    try:
        result = subprocess.run([str(SPEECH), "-IBc", DECODE], input=path.read_bytes(),
                                stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=75,
                                env={"HOME":str(HOME), "HF_HUB_OFFLINE":"1", "OMP_NUM_THREADS":"3",
                                     "OPENBLAS_NUM_THREADS":"1", "PATH":"/usr/bin:/bin"})
        if result.returncode == 0:
            text = json.loads(result.stdout)
            if isinstance(text,str) and text.strip():
                return "\nMachine transcript (English, unverified): " + text
    except Exception:
        pass
    return "\nTranscription unavailable; review audio manually."


def prepare(db, bot):
    row = db.execute("""SELECT id,key,body,media,tries FROM jobs
                        WHERE status='fetch' AND due<=? ORDER BY id LIMIT 1""", (time.time(),)).fetchone()
    if not row:
        return False
    job,key,caption,data,tries = row
    try:
        item = json.loads(data)
        path = download(bot,key,item)
        body = "Attachment (untrusted " + item["kind"] + "): " + str(path)
        if caption:
            body += "\nCaption: " + caption
        if item["kind"] in ("audio","voice"):
            if item["duration"] <= 120:
                body += transcript(path)
            else:
                body += "\nLong recording; review audio manually."
    except Rejected as e:
        reason = str(e)
    except Exception as e:
        if tries < 2:
            with db:
                db.execute("UPDATE jobs SET tries=tries+1,due=? WHERE id=?",
                           (int(time.time())+1+max(5*3**tries, getattr(e,"delay",0)), job))
            return True
        reason = "Attachment could not be downloaded. Please resend it."
    else:
        with db:
            db.execute("UPDATE jobs SET status='queued',tries=0,due=0,media=NULL,body=? WHERE id=?",
                       (body.replace("@","[at]").replace("\0",""),job))
        return True
    with db:
        db.execute("UPDATE jobs SET status='done',media=NULL,body=NULL WHERE id=?", (job,))
        db.execute("INSERT OR IGNORE INTO jobs(key,kind,body) VALUES(?,'text',?)",
                   ("reject:"+key.split(":")[1],reason))
    return True


class Inbox:
    """One serial fetcher for the listener. No polling or dispatch lock during I/O."""
    def __init__(self, typing):
        self.typing = typing
        self.wake = threading.Event()
        self.closed = False

    def run(self):
        while not self.closed:
            self.wake.wait()
            self.wake.clear()
            if self.closed:
                break
            try:
                db = database()
                try:
                    if not db.execute("SELECT 1 FROM jobs WHERE status='fetch' LIMIT 1").fetchone():
                        continue
                    bot = Bot()
                    while not self.closed and (cid := paired(db)) and prepare(db, bot):
                        if not self.closed:
                            flush(db, bot, cid, typing=self.typing)
                finally:
                    db.close()
            except Exception:
                print("Attachment pending; retry after next poll", flush=True)

    def __enter__(self):
        self.worker = threading.Thread(target=self.run, daemon=True)
        self.worker.start()
        return self

    def __exit__(self, *_):
        self.closed = True
        self.wake.set()
        self.worker.join(timeout=.2)


class Outbox:
    """Serial outbound sender off the listening loop so slow uploads never stall incoming updates."""
    def __init__(self, poll=2.0, bot_factory=Bot):
        self.poll = poll
        self.bot_factory = bot_factory
        self.wake = threading.Event()
        self.closed = False

    def run(self):
        db = database()
        bot = None
        try:
            bot = self.bot_factory()
            while not self.closed:
                wait = self.poll
                try:
                    cid = paired(db)
                    if cid:
                        flush_outbound(db, bot, cid)
                    next_due = next_outbound_due(db)
                    if next_due is not None:
                        wait = max(0.1, min(self.poll, next_due - time.time()))
                except Exception:
                    wait = min(self.poll, 5.0)
                self.wake.wait(wait)
                self.wake.clear()
        finally:
            db.close()

    def __enter__(self):
        self.worker = threading.Thread(target=self.run, daemon=True)
        self.worker.start()
        return self

    def __exit__(self, *_):
        self.closed = True
        self.wake.set()
        self.worker.join(timeout=.5)


class Typing:
    """One listener-owned timer. The durable job order also works across send processes."""
    TTL = 15 * 60
    INTERVAL = 4

    def __init__(self, db):
        self.boot = int(time.time())
        self.old = db.execute("SELECT coalesce(max(id),0) FROM jobs").fetchone()[0]
        self.fresh = deque(maxlen=128)  # local job numbers and times only
        self.bot = None
        self.active = None
        self.next_action = 0
        self.wake = threading.Event()
        self.closed = False

    def accept(self, job, stamp):
        now = time.time()
        if job > self.old and type(stamp) is int and max(self.boot, now-90) <= stamp <= now+30:
            self.fresh.append((job, stamp))

    def delivered(self, job, cid):
        # Never start on a failed/reviewed Codor post or a long-delayed retry.
        if self.active and job < self.active[0]:
            return
        if any(n == job and time.time()-stamp <= 90 for n, stamp in tuple(self.fresh)):
            self.active = (job, cid, time.monotonic()+self.TTL)
            self.wake.set()

    def unanswered(self, job, cid):
        private(CONFIG, True)
        if setting(CONFIG/"chat") != str(cid):
            return False
        db = sqlite3.connect((STATE/"queue.sqlite").as_uri()+"?mode=ro", uri=True, timeout=.2)
        try:
            return db.execute("""SELECT 1 FROM binding WHERE chat=? AND NOT EXISTS
                (SELECT 1 FROM jobs WHERE id>? AND kind!='reply' AND key!='ack'
                 AND key NOT LIKE 'reject:%' AND status='done')""",
                              (cid, job)).fetchone() is not None
        finally:
            db.close()

    def tick(self):
        if self.active is None:
            return None
        job, cid, end = self.active
        now = time.monotonic()
        if now >= end:
            return None
        if self.next_action > now:
            return min(end, self.next_action)-now
        self.next_action = now+self.INTERVAL
        try:
            if not self.unanswered(job, cid):
                self.next_action = 0  # no request made; a fresh question may start immediately
                return None
            if self.bot is None:
                self.bot = Bot()  # never share the polling session across threads
            self.bot.request("sendChatAction", {"chat_id": cid, "action": "typing"})
        except Retry as retry:
            self.next_action = max(self.next_action, time.monotonic()+retry.delay)
        except Exception:
            pass  # best effort; no raw API errors, queue writes, or listener backoff
        return max(.1, min(end, self.next_action)-time.monotonic())

    def run(self):
        while not self.closed:
            self.wake.clear()
            if not self.closed:
                self.wake.wait(self.tick())

    def __enter__(self):
        self.thread = threading.Thread(target=self.run, daemon=True)
        try:
            self.thread.start()
        except RuntimeError:
            self.thread = None
        return self

    def __exit__(self, *_):
        self.closed = True
        self.wake.set()
        if self.thread:
            self.thread.join(timeout=.2)


def codor(args, timeout):
    # No shell, inherited agent identity, waiting for replies, or output relay.
    return subprocess.run([str(CODOR), *args], cwd=PROJECT,
                          env={"HOME": str(HOME), "PATH": CODOR_PATH, "LANG": "C.UTF-8"},
                          stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                          timeout=timeout)


def dispatch(key, body, tries=0):
    message = "@" + DIRECTOR + " Telegram update " + key.split(":")[1] + ":\n" + body
    # The local CLI requires one positional body.
    try:
        p = codor(["post", "--channel", CHANNEL, message],
                  POST_TIMEOUTS[min(tries, len(POST_TIMEOUTS)-1)])
    except OSError:
        raise Retry() from None  # exec did not start
    if p.returncode or not re.search(rb"posted #[0-9]+", p.stdout):
        raise ValueError("Local receipt missing")


def posted(uid):
    """True or False from a completed channel read; None when it cannot tell."""
    try:
        p = codor(["search", "--channel", CHANNEL, "--limit", "100",
                   "Telegram update %d:" % uid], LOOKUP_TIMEOUT)
    except (OSError, subprocess.TimeoutExpired):
        return None
    if p.returncode or (p.stdout.strip() and not re.match(rb"#[0-9]+[ :]", p.stdout)):
        return None
    # Only the bridge posts as the owner with this first line; agents quoting it do not.
    return re.search(rb"^#[0-9]+ @%s chat @[A-Za-z0-9_.-]+ Telegram update %d:\r?$" % (re.escape(OWNER).encode(), uid),
                     p.stdout, re.MULTILINE) is not None


def tell(db, uid, why):
    enqueue(db, "lost:%d" % uid, "text",
            "Your message (Telegram update %d) %s. Please send it again if it is urgent." % (uid, why))


def postpone(db, number, status, due):
    with db:
        db.execute("UPDATE jobs SET status=?,due=? WHERE id=?", (status, int(due), number))


def recover(db, typing=None):
    """One unreceipted inbound message per pass, whether from a timeout or a restart.
    The caller holds dispatch.lock, so no post for it can be in flight here."""
    row = db.execute("""SELECT id,key,tries FROM jobs WHERE status='review' AND kind='reply' AND due<=?
                        ORDER BY due,id LIMIT 1""", (time.time(),)).fetchone()
    if not row:
        return
    number, key, tries = row
    uid = int(key.split(":")[1])
    found = posted(uid)
    if found:
        unread.pop(number, None)
        done(db, number)
        if typing:
            typing.delivered(number, paired(db))
    elif found is None:  # never post blindly
        unread[number] = n = unread.get(number, 0) + 1
        postpone(db, number, "review", time.time() + min(60, RECHECK * 2**min(n-1, 6)))
        if n == BLIND:
            tell(db, uid, "may not have reached the team: the channel cannot be read")
    else:
        unread.pop(number, None)
        if tries >= ATTEMPTS:
            postpone(db, number, "review", NEVER)  # left for a manual retry or confirm
            tell(db, uid, "did not reach the team after %d tries" % tries)
        else:
            postpone(db, number, "queued", time.time() + REPOST * 2**max(0, tries-1))


def done(db, number):
    out_retries.pop(number, None)
    with db:
        db.execute("""UPDATE jobs SET status='done',body=NULL,media=NULL,
                      due=CASE WHEN kind='reply' THEN 0 ELSE due END WHERE id=?""", (number,))


def flush_inbound(db, cid, typing=None):
    # Reserve durably before posting to Codor. Separate from outbound.lock so uploads never block replies.
    handle = lock("dispatch.lock")
    if not handle:
        return
    with handle:
        check(paired(db) == cid and cid)
        drain(db, None, cid, True, typing)
        recover(db, typing)


def flush_outbound(db, bot, cid):
    # Reserve durably before sending to Telegram. Serializes Outbox and CLI send without blocking inbound.
    handle = lock("outbound.lock")
    if not handle:
        return
    with handle:
        check(paired(db) == cid and cid)
        drain(db, bot, cid, False)


def flush(db, bot, cid, outbound_only=False, typing=None):
    if not outbound_only:
        flush_inbound(db, cid, typing)
    flush_outbound(db, bot, cid)


def next_outbound_due(db):
    """Earliest due time of an eligible outgoing job: the head text (FIFO) or any media upload."""
    dues = []
    text = db.execute(
        "SELECT due FROM jobs WHERE status='queued' AND kind='text' ORDER BY id LIMIT 1"
    ).fetchone()
    if text and text[0] < NEVER:
        dues.append(text[0])
    media = db.execute(
        "SELECT MIN(due) FROM jobs WHERE status='queued' AND kind!='reply' AND kind!='text' AND due<?",
        (NEVER,)).fetchone()
    if media and media[0] is not None:
        dues.append(media[0])
    return min(dues) if dues else None


def next_job(db, inbound, now):
    if inbound:
        row = db.execute("""SELECT id FROM jobs WHERE status='queued'
                            AND kind='reply' AND due<=?
                            ORDER BY tries,id LIMIT 1""", (now,)).fetchone()
        return row[0] if row else None
    # Outgoing texts stay in strict send order (id); waiting or retrying films/pictures never hold them back.
    text = db.execute(
        "SELECT id,due FROM jobs WHERE status='queued' AND kind='text' ORDER BY id LIMIT 1"
    ).fetchone()
    ready_text = text[0] if text and text[1] <= now else None
    media = db.execute("""SELECT id,tries FROM jobs WHERE status='queued'
                          AND kind!='reply' AND kind!='text' AND due<=?
                          ORDER BY tries,id LIMIT 1""", (now,)).fetchone()
    if ready_text is not None and media is not None:
        return ready_text if media[1] > 0 or ready_text < media[0] else media[0]
    return ready_text if ready_text is not None else (media[0] if media else None)


def drain(db, bot, cid, inbound, typing=None):
    for _ in range(16):
        number = next_job(db, inbound, time.time())
        if number is None:
            return
        key, kind, body, media, tries = db.execute(
            "SELECT key,kind,body,media,tries FROM jobs WHERE id=?", (number,)).fetchone()
        with db:
            db.execute("UPDATE jobs SET status='review',tries=tries+1 WHERE id=?", (number,))
            if inbound:  # also covers a restart in the middle of the post
                db.execute("UPDATE jobs SET due=? WHERE id=?", (int(time.time()) + GRACE, number))
        try:
            if kind == "reply":
                dispatch(key, body, tries)
            else:
                receipt = bot.deliver(cid, kind, body, media)
                check(receipt["chat"]["id"] == cid and receipt["message_id"] > 0)
        except Retry as e:
            if inbound and tries+1 >= ATTEMPTS:
                postpone(db, number, "review", NEVER)
                uid = int(key.split(":")[1])
                tell(db, uid, "did not reach the team after %d tries" % (tries+1))
                return
            if not inbound and isinstance(e, PartialSend):
                if tries+1 >= OUTBOUND_ATTEMPTS:
                    out_retries.pop(number, None)
                    postpone(db, number, "failed", NEVER)
                    if body and body.strip():
                        label = "picture" if kind == "photo" else "film"
                        note = "(The %s did not upload after %d tries.)" % (label, tries + 1)
                        enqueue(db, "caption:%d" % number, "text", body.rstrip() + "\n\n" + note)
                    print("Upload failed before full send after %d tries; job %d marked failed" % (tries+1, number), flush=True)
                    continue
                due = int(time.time()) + max(e.delay, min(300, 5 * 2**min(tries, 6))) + 1
                postpone(db, number, "queued", due)
                print("Upload cut off before full send; requeued job %d" % number, flush=True)
                continue
            if not inbound:
                n = out_retries[number] = out_retries.get(number, 0) + 1
                due = int(time.time()) + max(e.delay, min(300, 5 * 2**min(n - 1, 6))) + 1
                with db:
                    # Keep tries at least 1 so fresh texts go ahead, without burning cut-off attempts while offline.
                    db.execute("UPDATE jobs SET status='queued',due=?,tries=? WHERE id=?",
                               (due, max(1, tries), number))
                return
            due = int(time.time()) + max(e.delay, min(300, 5 * 2**min(tries, 6))) + 1
            with db:
                db.execute("UPDATE jobs SET status='queued',due=? WHERE id=?", (due,number))
            return
        except Exception:
            if inbound:  # count the grace from the end of the attempt
                postpone(db, number, "review", time.time() + GRACE)
            print("Delivery needs review; check status", flush=True)
        else:
            done(db, number)
            if inbound and typing:
                typing.delivered(number, cid)


def listen(db):
    guard = lock("listen.lock")
    check(guard, "Listener already active")
    with guard, Typing(db) as typing, Inbox(typing) as inbox, Outbox() as outbox:
        bot = Bot()
        failures, checked = 0, False
        while True:
            try:
                if not checked:
                    check(not bot.request("getWebhookInfo", {})["url"], "Active webhook; polling refused")
                    checked = True
                cid = connect(db)
                if cid:
                    flush_inbound(db, cid, typing=typing)
                    inbox.wake.set()
                    outbox.wake.set()
                # Poll briefly while an inbound message still needs a post or a lookup.
                waiting = db.execute("""SELECT 1 FROM jobs WHERE kind='reply' AND due<?
                    AND status IN ('queued','review') LIMIT 1""", (NEVER,)).fetchone()
                updates = bot.request("getUpdates", {"offset": offset(), "timeout": 5 if waiting else 22,
                                                       "allowed_updates": '["message"]'})
                for update in updates:
                    ingest(db, update, typing)
                failures = 0
            except (Retry, requests.RequestException, ValueError, KeyError) as exc:
                checked = False
                failures = min(failures+1, 8)
                delay = max(getattr(exc, "delay", 0), min(300, 2**failures))
                print("Poll unavailable; backing off", flush=True)
                time.sleep(delay)


def extension(kind, blob):
    if kind == "photo":
        if blob.startswith(b"\xff\xd8\xff"):
            return "jpg"
        if blob.startswith(b"\x89PNG\r\n\x1a\n"):
            return "png"
    if kind == "video" and blob[4:8] == b"ftyp":
        return "mp4"
    raise Refuse("Expected JPEG, PNG or MP4 evidence")


def evidence(kind, path):
    # Anchor every lookup to an open parent, rejecting symlinks and special files.
    root = EVIDENCE
    rel = Path(path).absolute().relative_to(root)
    check(rel.parts and ".." not in rel.parts, "Outside evidence directory")
    flags = os.O_RDONLY | os.O_NOFOLLOW
    fd = os.open(root, flags | os.O_DIRECTORY)
    try:
        for part in rel.parts[:-1]:
            child = os.open(part, flags | os.O_DIRECTORY, dir_fd=fd)
            os.close(fd)
            fd = child
        with os.fdopen(os.open(rel.name, flags | os.O_NONBLOCK, dir_fd=fd), "rb") as f:
            attr = os.fstat(f.fileno())
            limit = 10000000 if kind == "photo" else 50000000
            check(stat.S_ISREG(attr.st_mode) and attr.st_nlink == 1 and attr.st_size <= limit,
                  "Invalid evidence file or size")
            blob = f.read(limit + 1)
            check(len(blob) == attr.st_size)
            extension(kind, blob)
            return blob
    finally:
        os.close(fd)


def send_limit(kind, body, media):
    if kind in ("photo", "video"):
        send_secs, read_secs = upload_timeout(len(media) + len(body.encode("utf-8")) + 1024)
        return send_secs + read_secs
    return 46


def wait_outbound(db, bot, cid, job, limit):
    """Flush or wait for Outbox to finish this job, up to limit, then return its settled status."""
    deadline = time.monotonic() + limit
    while True:
        flush_outbound(db, bot, cid)
        kind, status, due = db.execute("SELECT kind,status,due FROM jobs WHERE id=?", (job,)).fetchone()
        now = time.time()
        if status in ("done", "failed") or (status == "queued" and due > now):
            return status
        probe = lock("outbound.lock")
        if probe:
            with probe:
                kind, status, due = db.execute("SELECT kind,status,due FROM jobs WHERE id=?", (job,)).fetchone()
                now = time.time()
                blocked_text = (
                    status == "queued" and kind == "text" and
                    db.execute(
                        "SELECT 1 FROM jobs WHERE status='queued' AND kind='text' AND id<? AND due>? LIMIT 1",
                        (job, now)).fetchone() is not None
                )
            if status in ("done", "failed", "review") or (status == "queued" and (due > now or blocked_text)):
                return status
            if time.monotonic() >= deadline:
                return status
            continue
        if time.monotonic() >= deadline:
            return db.execute("SELECT status FROM jobs WHERE id=?", (job,)).fetchone()[0]
        time.sleep(0.1)


def send(db, args, stream, bot=None):
    kind = "text"
    media = b""
    if args:
        check(len(args) == 2 and args[0] in ("--photo","--video"), "Bad send arguments")
        kind = args[0][2:]
        media = evidence(kind, args[1])
    body = stream.read(16385).decode("utf-8").rstrip("\r\n")
    check(body.strip() and "\0" not in body and
          len(body.encode("utf-16-le")) <= (8192 if kind == "text" else 2048), "Invalid text length")
    digest = hashlib.sha256(kind.encode()+b"\0"+body.encode()+b"\0")
    digest.update(media)
    job = enqueue(db, digest.hexdigest(), kind, body, media or None)
    cid = paired(db)
    if cid:
        status = wait_outbound(db, bot or Bot(), cid, job, send_limit(kind, body, media))
    else:
        status = db.execute("SELECT status FROM jobs WHERE id=?", (job,)).fetchone()[0]
    print("job", job, status)


def main(args):
    db = database()
    if args == ["listen"]:
        listen(db)
    elif args[:1] == ["send"]:
        send(db, args[1:], sys.stdin.buffer)
    elif args == ["status"]:
        guard = lock("listen.lock")
        print("listener", "stopped" if guard else "active", "paired", "yes" if paired(db) else "no")
        if guard:
            guard.close()
        for kind, status, count in db.execute("SELECT kind,status,count(*) FROM jobs GROUP BY kind,status"):
            print(kind, status, count)
        for (number,) in db.execute("SELECT id FROM jobs WHERE status='review'"):
            print("check receipt for job", number)
        for (number,) in db.execute("SELECT id FROM jobs WHERE status='failed'"):
            print("failed job", number)
    elif len(args) == 2 and args[0] in ("retry", "confirm") and args[1].isdecimal():
        in_guard = lock("dispatch.lock")
        check(in_guard, "Delivery active; try later")
        out_guard = lock("outbound.lock")
        if not out_guard:
            in_guard.close()
            raise Refuse("Delivery active; try later")
        with in_guard, out_guard, db:
            number = int(args[1])
            row = db.execute("SELECT status FROM jobs WHERE id=?", (number,)).fetchone()
            if args[0] == "confirm":
                check(row == ("review",), "Job not awaiting review")
                done(db, number)
            else:
                check(row in (("review",), ("failed",)), "Job not awaiting review or failed")
                db.execute("UPDATE jobs SET status='queued',due=0,tries=0 WHERE id=?", (number,))
            print("Updated job", number)
    else:
        raise Refuse("Use listen | status | send [--photo PATH | --video PATH] | retry ID | confirm ID")


if __name__ == "__main__":
    os.umask(0o077)
    logging.disable(logging.CRITICAL)
    try:
        check(len(sys.argv) > 2 and sys.argv[1] == "--project", "Start with --project DIR")
        configure(sys.argv[2])
        main(sys.argv[3:])
    except Refuse as exc:
        print(str(exc), file=sys.stderr)
        sys.exit(78)
    except Exception:
        print("Bridge unavailable; check private configuration, queue and local services", file=sys.stderr)
        sys.exit(1)
