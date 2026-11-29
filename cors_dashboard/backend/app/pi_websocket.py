# backend/app/pi_websocket.py
import asyncio
import logging
from typing import Dict
from fastapi import WebSocket, WebSocketDisconnect
from starlette.websockets import WebSocketState

class PiConnectionManager:
    def __init__(self):
        self.active_connections: Dict[str, WebSocket] = {}
        self.connection_locks: Dict[str, asyncio.Lock] = {}
        self.token_rotation_capable: Dict[str, WebSocket] = {}

    async def connect(self, serial: str, websocket: WebSocket):
        await websocket.accept()
        previous = self.active_connections.get(serial)
        self.active_connections[serial] = websocket
        self.token_rotation_capable.pop(serial, None)
        self.connection_locks[serial] = asyncio.Lock()
        if previous and previous is not websocket:
            try:
                await asyncio.wait_for(
                    previous.close(code=1012, reason="superseded by newer connection"),
                    timeout=1.0,
                )
            except Exception:
                pass
        # logging.info(f"Pi '{serial}' connected via WebSocket.")

    def disconnect(self, serial: str, websocket: WebSocket | None = None):
        current = self.active_connections.get(serial)
        if current is not None and (websocket is None or current is websocket):
            del self.active_connections[serial]
            self.connection_locks.pop(serial, None)
            self.token_rotation_capable.pop(serial, None)
            # logging.info(f"Pi '{serial}' disconnected from WebSocket.")

    def has_replacement(self, serial: str, websocket: WebSocket) -> bool:
        current = self.active_connections.get(serial)
        return current is not None and current is not websocket

    async def send_personal_message(self, serial: str, message: dict, *, expected_websocket=None) -> bool:
        if serial in self.active_connections:
            websocket = self.active_connections[serial]
            lock = self.connection_locks.get(serial)
            if lock is None:
                return False
            try:
                if expected_websocket is not None and websocket is not expected_websocket:
                    return False
                if websocket.client_state != WebSocketState.CONNECTED:
                    self.disconnect(serial, websocket)
                    return False

                async with lock:
                    if self.active_connections.get(serial) is not websocket:
                        return False
                    await asyncio.wait_for(websocket.send_json(message), timeout=2.0)
                return True
            except (WebSocketDisconnect, RuntimeError, OSError):
                # Lỗi mạng -> Xóa kết nối im lặng
                self.disconnect(serial, websocket)
                return False
            except Exception as e:
                logging.warning(f"Send to Pi '{serial}' error: {e}")
                self.disconnect(serial, websocket)
                return False
        return False

pi_manager = PiConnectionManager()
