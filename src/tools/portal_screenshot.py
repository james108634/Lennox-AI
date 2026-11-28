#!/usr/bin/env python3
import json
import random
import string
import sys
import urllib.parse
from gi.repository import Gio, GLib

interactive = "--interactive" in sys.argv
bus = Gio.bus_get_sync(Gio.BusType.SESSION, None)
sender = bus.get_unique_name().lstrip(":").replace(".", "_")
token = "lennox_" + "".join(random.choices(string.ascii_lowercase + string.digits, k=8))
expected_path = f"/org/freedesktop/portal/desktop/request/{sender}/{token}"

loop = GLib.MainLoop()
result = {"ok": False, "error": "Timed out waiting for screenshot portal."}

def on_response(_conn, _sender, _path, _iface, _signal, params):
    code, res_dict = params.unpack()
    if code == 0 and "uri" in res_dict:
        uri = res_dict["uri"]
        file_path = urllib.parse.unquote(urllib.parse.urlparse(uri).path)
        result.clear()
        result.update({"ok": True, "uri": uri, "path": file_path})
    elif code == 1:
        result.clear()
        result.update({"ok": False, "error": "Screenshot cancelled by user."})
    else:
        result.clear()
        result.update({"ok": False, "error": f"Screenshot portal returned status {code}."})
    loop.quit()

sub_id = bus.signal_subscribe(
    "org.freedesktop.portal.Desktop",
    "org.freedesktop.portal.Request",
    "Response",
    expected_path,
    None,
    Gio.DBusSignalFlags.NONE,
    on_response,
)

GLib.timeout_add_seconds(30, lambda: (loop.quit(), False)[1])

try:
    options = {
        "handle_token": GLib.Variant("s", token),
        "modal": GLib.Variant("b", True),
        "interactive": GLib.Variant("b", interactive),
    }
    bus.call_sync(
        "org.freedesktop.portal.Desktop",
        "/org/freedesktop/portal/desktop",
        "org.freedesktop.portal.Screenshot",
        "Screenshot",
        GLib.Variant("(sa{sv})", ("", options)),
        GLib.VariantType("(o)"),
        Gio.DBusCallFlags.NONE,
        10000,
        None,
    )
    loop.run()
except Exception as e:
    result = {"ok": False, "error": str(e)}
finally:
    bus.signal_unsubscribe(sub_id)

print(json.dumps(result))
