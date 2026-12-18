"""Process-local integration fixture. Each authenticated user owns an isolated in-memory DB.

The dict chooses the user's store; the same SQLite state machine as production
runs inside it so confirmation, expiry, retries and status codes stay identical.
Nothing is persisted across fixture instances or process restarts.
"""
from contextlib import contextmanager
from threading import RLock
import time

from .memory import DomainError, MemoryStore, identity


class DictMemoryStore:
    def __init__(self, *, clock=time.time):
        self.clock = clock
        self._users = {}
        self._lock = RLock()
        self._closed = False

    @contextmanager
    def _for_user(self, user_id):
        uid = identity(user_id)
        with self._lock:
            if self._closed:
                # A real store would fail here too; silently starting a fresh empty
                # DB after close() is how "demo passed, production lost data" starts.
                raise DomainError(503, "MEMORY_UNAVAILABLE", "替身已关闭，请重新注入 store。")
            if uid not in self._users:
                self._users[uid] = MemoryStore(":memory:", clock=self.clock)
            yield self._users[uid]

    def record_source(self, user_id, session_id, turn_id, input_id, text, *,
                      save_authorized=False, authorized_text=None):
        with self._for_user(user_id) as store:
            return store.record_source(user_id, session_id, turn_id, input_id, text,
                                       save_authorized=save_authorized,
                                       authorized_text=authorized_text)

    def list_memories(self, user_id):
        with self._for_user(user_id) as store:
            return store.list_memories(user_id)

    def read_summary_state(self, user_id, session_id):
        with self._for_user(user_id) as store:
            return store.read_summary_state(user_id, session_id)

    def read_summary(self, user_id, session_id):
        return self.read_summary_state(user_id, session_id)[0]

    def begin_summary_refresh(self, user_id, session_id):
        with self._for_user(user_id) as store:
            return store.begin_summary_refresh(user_id, session_id)

    def save_summary(self, user_id, session_id, fields, *, window_end_turn=None,
                     source_count=0, updated_at=None, expected_snapshot=None,
                     refresh_fence=None, turn_seq=None, turn_ts=None, provenance_verified=False):
        with self._for_user(user_id) as store:
            return store.save_summary(user_id, session_id, fields,
                                      window_end_turn=window_end_turn,
                                      source_count=source_count, updated_at=updated_at,
                                      expected_snapshot=expected_snapshot, refresh_fence=refresh_fence,
                                      turn_seq=turn_seq, turn_ts=turn_ts,
                                      provenance_verified=provenance_verified)

    def delete_summary(self, user_id, session_id):
        with self._for_user(user_id) as store:
            return store.delete_summary(user_id, session_id)

    def apply_memory(self, user_id, cmd):
        return self.apply_memory_with_status(user_id, cmd)[0]

    def apply_memory_with_status(self, user_id, cmd):
        with self._for_user(user_id) as store:
            return store.apply_memory_with_status(user_id, cmd)

    def close(self):
        with self._lock:
            if self._closed:
                return
            for store in self._users.values():
                store.close()
            self._users.clear()
            self._closed = True
