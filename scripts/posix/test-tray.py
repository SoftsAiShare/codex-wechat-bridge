"""Verify the exported tray using a private session bus. No real bridge is started."""
import json
import subprocess
import sys
from gi.repository import Gio, GLib

proc = subprocess.Popen(['/usr/bin/python3', sys.argv[1], '--self-test'], text=True,
                        stdin=subprocess.PIPE, stdout=subprocess.PIPE)
try:
    assert proc.stdout.readline().strip() == 'ready'
    models = [json.loads(line) for line in sys.stdin]
    proc.stdin.write(json.dumps(models[0]) + '\n')
    proc.stdin.flush()
    name = proc.stdout.readline().strip()
    assert name.startswith(':')
    bus = Gio.bus_get_sync(Gio.BusType.SESSION, None)

    def call(path, interface, method, sig, args):
        return bus.call_sync(name, path, interface, method, GLib.Variant(sig, args),
                             None, 0, 3000, None).unpack()

    def check(view):
        props = call('/StatusNotifierItem', 'org.freedesktop.DBus.Properties', 'GetAll',
                     '(s)', ('org.kde.StatusNotifierItem',))[0]
        assert len(props['IconPixmap'][0][2]) == 32 * 32 * 4
        assert props['ToolTip'][3] == view['detail']
        layout = call('/MenuBar', 'com.canonical.dbusmenu', 'GetLayout', '(iias)', (0, -1, []))
        items = layout[1][2]
        assert items[3][1]['label'] == view['open']
        assert items[1][1]['visible'] == (view['detail'] != view['open'])
        assert items[7][1]['label'] == view['restart']
        assert items[7][1]['icon-name'] == 'view-refresh-symbolic'
        assert items[7][1]['enabled'] == view['canStop']
        assert items[8][1]['label'] == view['stop']
        assert items[8][1]['enabled'] == view['canStop']

    check(models[0])
    proc.stdin.write(json.dumps(models[1]) + '\n')
    proc.stdin.flush()
    import time
    time.sleep(0.2)
    check(models[1])
    call('/StatusNotifierItem', 'org.kde.StatusNotifierItem', 'Activate', '(ii)', (0, 0))
    assert proc.stdout.readline().strip() == 'open'
    call('/MenuBar', 'com.canonical.dbusmenu', 'Event', '(isvu)', (5, 'clicked', GLib.Variant('s', ''), 0))
    assert proc.stdout.readline().strip() == 'tasks'
    print('Ubuntu tray menu, activation and language switch OK')
finally:
    proc.stdin.close()
    proc.wait(4)
