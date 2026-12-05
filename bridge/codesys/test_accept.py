# SPDX-License-Identifier: BUSL-1.1
# The CODESYS bridge listens on loopback for rung: a local process that connects first with a wrong token (or
# garbage) is closed, and the bridge still serves rung afterwards:  python bridge/codesys/test_accept.py
import json
import os
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
SOURCE = open(os.path.join(HERE, "rung_bridge_codesys.py"), encoding="utf-8").read()


class Client(object):
    def __init__(self, first):
        self.first = first
        self.closed = False

    def GetStream(self):
        return self

    def Close(self):
        self.closed = True


class Listener(object):
    def __init__(self, clients):
        self.clients = list(clients)

    def AcceptTcpClient(self):
        return self.clients.pop(0)


class Reader(object):
    def __init__(self, stream, encoding):
        self.stream = stream

    def ReadLine(self):
        return self.stream.first


class Writer(object):
    def __init__(self, stream, encoding):
        self.stream = stream


class AcceptTest(unittest.TestCase):
    def test_wrong_clients_are_closed_and_rung_is_served(self):
        ns = {"json": json, "TOKEN": "secret", "StreamReader": Reader, "StreamWriter": Writer, "UTF8Encoding": lambda bom: None}
        exec(SOURCE[SOURCE.index("def accept"):SOURCE.index("def serve")], ns)
        wrong, garbage, empty, rung = Client('{"token": "guess"}'), Client("not json"), Client(None), Client('{"token": "secret"}')
        client, reader, writer = ns["accept"](Listener([wrong, garbage, empty, rung]))
        self.assertIs(client, rung)
        self.assertFalse(rung.closed)
        self.assertTrue(wrong.closed and garbage.closed and empty.closed)


if __name__ == "__main__":
    unittest.main()
