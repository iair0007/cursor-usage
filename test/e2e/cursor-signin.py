"""End to end: a real Cursor encrypts a fake sign-in, the packaged extension reads it.

usage: cursor-signin.py <cursor executable> <unpacked extension dir> <work dir>

Phase 1 runs Cursor alone until it has sealed a plaintext fake token. Phase 2
runs it again with the extension loaded and requires the extension to open that
token. Cursor's servers must be unreachable, or it would reject the fake token
and sign itself out.
"""

import base64
import json
import os
import pathlib
import signal
import sqlite3
import subprocess
import sys
import time

cursor, work = sys.argv[1], pathlib.Path(sys.argv[3]).resolve()
# Cursor silently ignores a relative --extensionDevelopmentPath.
extension = pathlib.Path(sys.argv[2]).resolve()
user_data = work / 'user-data'
db_path = user_data / 'User' / 'globalStorage' / 'state.vscdb'
PREFIX = 'cursor-safe-storage:v1:'
TOKEN = 'cursorAuth/accessToken'
FLAG = 'cursor.storage.authTokenEncryptionAtRest'


def fake_jwt():
    part = lambda o: base64.urlsafe_b64encode(json.dumps(o).encode()).decode().rstrip('=')
    return f"{part({'alg': 'HS256'})}.{part({'sub': 'auth0|user_E2E', 'exp': 4102444800, 'type': 'session'})}.sig"


def query(sql, args=()):
    db = sqlite3.connect(db_path, timeout=30)
    try:
        rows = db.execute(sql, args).fetchall()
        db.commit()
        return rows
    finally:
        db.close()


def stored_token():
    try:
        rows = query('SELECT value FROM ItemTable WHERE key = ?', (TOKEN,))
    except sqlite3.Error:
        return ''
    if not rows:
        return ''
    return rows[0][0] if isinstance(rows[0][0], str) else rows[0][0].decode()


def launch(*extra):
    args = [
        cursor, f'--user-data-dir={user_data}', f'--extensions-dir={work / "extensions"}',
        '--no-sandbox', '--disable-gpu', '--disable-updates', '--skip-welcome',
        '--disable-workspace-trust', '--proxy-server=127.0.0.1:9', *extra,
    ]
    if sys.platform == 'linux':
        args.append('--password-store=gnome-libsecret')
    log = open(work / 'cursor-stdout.log', 'ab')
    return subprocess.Popen(args, stdout=log, stderr=log, start_new_session=sys.platform != 'win32')


def stop(process):
    """Ask Cursor to quit so it flushes its state, then make sure it has."""
    if sys.platform == 'win32':
        subprocess.run(['taskkill', '/T', '/PID', str(process.pid)], capture_output=True)
    else:
        try:
            os.killpg(process.pid, signal.SIGINT)
        except ProcessLookupError:
            pass
    try:
        process.wait(timeout=20)
    except subprocess.TimeoutExpired:
        pass
    if sys.platform == 'win32':
        subprocess.run(['taskkill', '/F', '/T', '/PID', str(process.pid)], capture_output=True)
    else:
        try:
            os.killpg(process.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
    time.sleep(3)


def wait_for(condition, seconds):
    deadline = time.time() + seconds
    while time.time() < deadline:
        value = condition()
        if value:
            return value
        time.sleep(2)
    return None


def extension_log():
    lines = []
    for file in user_data.glob('logs/**/*Cursor Usage*.log'):
        lines += file.read_text(encoding='utf-8', errors='replace').splitlines()
    return lines


def fail(message):
    print(f'FAIL: {message}')
    for file in [work / 'cursor-stdout.log', *user_data.glob('logs/**/main.log')]:
        if file.exists():
            print(f'--- tail of {file.name}')
            print('\n'.join(file.read_text(encoding='utf-8', errors='replace').splitlines()[-40:]))
    print('--- extension log')
    print('\n'.join(extension_log()[-40:]))
    sys.exit(1)


db_path.parent.mkdir(parents=True, exist_ok=True)
for table in ('ItemTable', 'cursorDiskKV'):
    query(f'CREATE TABLE IF NOT EXISTS {table} (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB)')
jwt = fake_jwt()
for key, value in ((TOKEN, jwt), ('cursorAuth/refreshToken', jwt), (FLAG, 'true')):
    query('INSERT INTO ItemTable VALUES (?, ?)', (key, value))

print('Phase 1: Cursor seals the plaintext token')
process = launch()
wait_for(lambda: stored_token().startswith(PREFIX), 90)
stop(process)
if not stored_token().startswith(PREFIX):
    fail('Cursor never encrypted the token')
print(f'  stored token now starts with {PREFIX}')

print('Phase 2: the packaged extension opens it')
# Cursor resets the flag from a server setting it cannot fetch here.
query('INSERT INTO ItemTable VALUES (?, ?)', (FLAG, 'true'))
process = launch(f'--extensionDevelopmentPath={extension}')
done = wait_for(lambda: [l for l in extension_log()
                         if 'Session resolved' in l or 'No Cursor session' in l or 'not readable' in l], 150)
still_sealed = stored_token().startswith(PREFIX)
stop(process)

for line in extension_log():
    if any(word in line for word in ('activated', 'sign-in', 'Session', 'session', 'secret', 'eychain', 'state.vscdb')):
        print('  ' + line)
if not done:
    fail('the extension never reported a session')
if not still_sealed:
    fail('the token was no longer encrypted, so this run proved nothing')
if not any('Opened the encrypted Cursor sign-in' in l for l in extension_log()):
    fail('the extension did not decrypt the token')
if not any('Session resolved (source: ide, user: user_E2E' in l for l in extension_log()):
    fail('the extension did not sign in with the decrypted token')
print('PASS')
