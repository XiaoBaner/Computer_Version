"""Exercise the direct review handshake without opening a network socket."""

from threading import Event
from urllib.request import Request

import pytest

from conversation import interruptible_http as http


HOST = "dashscope.aliyuncs.com"
URL = f"https://{HOST}/compatible-mode/v1/chat/completions"


class Connection:
    def __init__(self, host, *, timeout, **kwargs):
        self.timeout = timeout
        self.sock = None
        self.closed = Event()

    def connect(self):
        self.sock = self
        http._request.get().track(self)

    def settimeout(self, timeout):
        self.socket_timeout = timeout

    def close(self):
        self.closed.set()


@pytest.fixture
def handler(monkeypatch):
    monkeypatch.setattr(http, "_HTTPSConnection", Connection)
    # Stop at the factory urllib would have used to send the POST.
    monkeypatch.setattr(http.HTTPSHandler, "do_open",
                        lambda self, factory, req, **options: factory)
    return http.WatchedHTTPSHandler()


def request(accept, url=URL, method="POST"):
    return Request(url, method=method, headers={"Accept": accept})


@pytest.fixture
def reserved(handler, monkeypatch):
    published = Event()

    class Handoff(Event):
        def wait(self, timeout=None):
            published.set()
            return super().wait(timeout)

    monkeypatch.setattr(http, "Event", Handoff)
    assert handler.https_open(request("text/event-stream")) is Connection
    assert published.wait(2)
    with handler._guard:
        conn, used, _ = handler._spare
    return conn, used


def test_spare_only_claimed_once_and_tracked_by_new_lease(handler, reserved):
    conn, used = reserved
    take = handler.https_open(request("application/json"))
    with http.RequestLease(http.deadline.monotonic() + 5) as lease:
        assert take(HOST, timeout=.72) is conn
        assert used.is_set() and not conn.closed.is_set()
        assert lease.sock is conn.sock
        assert conn.timeout == conn.socket_timeout == .72
        assert take(HOST, timeout=.45).sock is None
    assert lease.sock is None


def test_unused_spare_closes_on_expiry(handler, monkeypatch):
    closed = Event()
    monkeypatch.setattr(Connection, "close", lambda self: closed.set())
    handler._window = 0
    handler.https_open(request("text/event-stream"))
    assert closed.wait(2)
    assert handler._spare is None and not handler._pending
    assert handler._take(HOST, timeout=1).sock is None


@pytest.mark.parametrize("target", ["proxy", "tunnel", "other", "path", "get"])
def test_never_preconnect_or_take_on_other_routes(handler, target, monkeypatch):
    monkeypatch.setattr(handler, "_start", lambda *_: pytest.fail("unexpected preconnect"))
    for accept in ("text/event-stream", "application/json"):
        url = URL.replace(HOST, "elsewhere.invalid") if target == "other" else URL
        if target == "path":
            url += "/other"
        req = request(accept, url, "GET" if target == "get" else "POST")
        if target == "proxy":
            monkeypatch.setattr(req, "has_proxy", lambda: True)
        if target == "tunnel":
            req._tunnel_host = "proxy.invalid"
        assert handler.https_open(req) is Connection


def test_cancel_during_handoff_closes_claimed_spare(handler, reserved, monkeypatch):
    conn, used = reserved
    monkeypatch.setattr(http, "_interrupt", lambda sock: sock.close())
    with http.RequestLease(http.deadline.monotonic() + 5) as lease:
        lease.cancelled = lambda: True
        with pytest.raises(http.ProviderRequestCancelled):
            handler._take(HOST, timeout=1)
        assert used.is_set() and conn.closed.is_set()
    assert lease.sock is None
