#!/usr/bin/python3
"""Ubuntu StatusNotifierItem and DBusMenu. Uses the desktop's PyGObject runtime."""
import json
import io
import sys
from pathlib import Path

try:
    from gi.repository import Gio, GLib
except ImportError:
    print("Install python3-gi for the optional Ubuntu tray.", file=sys.stderr)
    sys.exit(0)

V = GLib.Variant
SNI = 'org.kde.StatusNotifierItem'
MENU = 'com.canonical.dbusmenu'
WATCH = 'org.kde.StatusNotifierWatcher'
ITEM_PATH = '/StatusNotifierItem'
MENU_PATH = '/MenuBar'
KEYS = ('', 'state', 'detail', '-', 'open', 'tasks', '-', 'start', 'restart', 'stop', '-', 'exit')
# Use the session's symbolic icons so the panel can choose size and contrast.
GLYPHS = {'open': 'view-grid-symbolic', 'tasks': 'x-office-calendar-symbolic',
          'start': 'media-playback-start-symbolic', 'restart': 'view-refresh-symbolic',
          'stop': 'media-playback-stop-symbolic', 'exit': 'system-shutdown-symbolic'}
FLAGS = {'start': 'canStart', 'stop': 'canStop', 'restart': 'canStop', 'exit': 'canExit'}
model = {}
revision = 0
loop = GLib.MainLoop()


def send(command):
    print(command, flush=True)


icons = {color: [(32, 32, Path(__file__).with_name('tray-' + color + '.argb').read_bytes())]
         for color in ('green', 'amber', 'grey')}


def menu_item(i):
    key = KEYS[i]
    if key == '-':
        return {'type': V('s', 'separator')}
    if not i:
        return {'children-display': V('s', 'submenu')}
    enabled = model.get(FLAGS.get(key), key not in ('state', 'detail'))
    visible = key != 'detail' or model[key] != model['open']
    props = {'label': V('s', model[key]), 'enabled': V('b', enabled), 'visible': V('b', visible)}
    if key in GLYPHS:
        props['icon-name'] = V('s', GLYPHS[key])
    return props


def layout(i, depth):
    children = [layout(j, 0) for j in range(1, len(KEYS))] if not i and depth else []
    return V('(ia{sv}av)', (i, menu_item(i), children))


def activate(i, event):
    if 0 < i < len(KEYS) and event == 'clicked' and KEYS[i] != '-' and menu_item(i)['enabled'].unpack():
        send(KEYS[i])


def call(conn, sender, path, interface, name, params, invocation):
    args = params.unpack()
    reply = None
    try:
        if name == 'Activate':
            send('open')
        elif name == 'SecondaryActivate':
            send('tasks')
        elif name == 'GetLayout':
            reply = V.new_tuple(V('u', revision), layout(args[0], args[1]))
        elif name == 'GetGroupProperties':
            ids = args[0] or range(len(KEYS))
            reply = V('(a(ia{sv}))', ([(i, menu_item(i)) for i in ids if 0 <= i < len(KEYS)],))
        elif name == 'GetProperty':
            reply = V('(v)', (menu_item(args[0])[args[1]],))
        elif name == 'Event':
            activate(*args[:2])
        elif name == 'EventGroup':
            for event in args[0]:
                activate(*event[:2])
            reply = V('(ai)', ([],))
        elif name == 'AboutToShow':
            send('refresh')
            reply = V('(b)', (False,))
        elif name == 'AboutToShowGroup':
            reply = V('(aiai)', ([], []))
        invocation.return_value(reply)
    except (KeyError, IndexError, TypeError, ValueError):
        invocation.return_dbus_error('org.freedesktop.DBus.Error.InvalidArgs', 'Invalid menu item')


def properties(interface):
    if interface == MENU:
        return {'Version': V('u', 3), 'Status': V('s', 'normal'), 'TextDirection': V('s', 'ltr'),
                'IconThemePath': V('as', [])}
    title = model['title'] + ' · ' + model['state']
    return {'Category': V('s', 'ApplicationStatus'), 'Id': V('s', 'codex-wechat-bridge'),
            'Title': V('s', title), 'Status': V('s', 'Active'), 'WindowId': V('u', 0),
            'IconName': V('s', ''), 'IconPixmap': V('a(iiay)', icons[model['color']]),
            'ItemIsMenu': V('b', False), 'Menu': V('o', MENU_PATH),
            'ToolTip': V('(sa(iiay)ss)', ('', [], title, model['detail']))}


def register(path, interface, methods):
    xml = '<node><interface name="' + interface + '">'
    for name, ins, outs in methods:
        xml += '<method name="' + name + '">'
        for direction, types in [('in', ins), ('out', outs)]:
            for sig in types.split():
                xml += '<arg direction="' + direction + '" type="' + sig + '"/>'
        xml += '</method>'
    for name, value in properties(interface).items():
        xml += '<property name="' + name + '" type="' + value.get_type_string() + '" access="read"/>'
    info = Gio.DBusNodeInfo.new_for_xml(xml + '</interface></node>').interfaces[0]
    bus.register_object(path, info, call, lambda *args: properties(interface)[args[-1]], None)


def on_input(fd, condition):
    global revision, model
    line = commands.readline()
    if not line:
        loop.quit()
        return False
    model = json.loads(line)
    revision += 1
    bus.emit_signal(None, MENU_PATH, MENU, 'LayoutUpdated', V('(ui)', (revision, 0)))
    for name in ('NewIcon', 'NewToolTip', 'NewTitle'):
        bus.emit_signal(None, ITEM_PATH, SNI, name, None)
    if model['error']:
        bus.call('org.freedesktop.Notifications', '/org/freedesktop/Notifications',
                 'org.freedesktop.Notifications', 'Notify',
                 V('(susssasa{sv}i)', (model['title'], 0, '', model['title'], model['error'], [], {}, 5000)),
                 None, 0, 2000, None, None)
    return True


def appeared(conn, name, owner):
    conn.call(WATCH, '/StatusNotifierWatcher', WATCH, 'RegisterStatusNotifierItem',
              V('(s)', (ITEM_PATH,)), None, 0, 4000, None, None)


send('ready')
# Avoid TextIOWrapper read-ahead, which can hide a second pending command from GLib.
commands = io.FileIO(sys.stdin.fileno(), 'rb', closefd=False)
initial = commands.readline()
if not initial:
    sys.exit(0)
model = json.loads(initial)
bus = Gio.bus_get_sync(Gio.BusType.SESSION, None)
register(ITEM_PATH, SNI, [('Activate','i i',''), ('SecondaryActivate','i i',''), ('ContextMenu','i i',''), ('Scroll','i s','')])
register(MENU_PATH, MENU, [
    ('GetLayout','i i as','u (ia{sv}av)'), ('GetGroupProperties','ai as','a(ia{sv})'),
    ('GetProperty','i s','v'), ('Event','i s v u',''), ('EventGroup','a(isvu)','ai'),
    ('AboutToShow','i','b'), ('AboutToShowGroup','ai','ai ai')])
Gio.bus_watch_name_on_connection(bus, WATCH, 0, appeared, None)
GLib.io_add_watch(sys.stdin, GLib.PRIORITY_DEFAULT, GLib.IO_IN | GLib.IO_HUP, on_input)
if '--self-test' in sys.argv:
    print(bus.get_unique_name(), flush=True)
loop.run()
