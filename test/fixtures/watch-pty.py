import errno
import fcntl
import json
import os
import pty
import signal
import struct
import subprocess
import sys
import termios


def timed_out(_signal, _frame):
    raise TimeoutError("watch did not complete the pseudo-terminal probe")


node, config, name, phase = sys.argv[1:]
pending = phase == "pending observation"
preload = ["--import", "./test/fixtures/watch-observation.mjs"] if pending else []
env = dict(os.environ, TERM="xterm")
env.pop("NO_COLOR", None)
master, slave = pty.openpty()
fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", 24, 80, 0, 0))
child = subprocess.Popen(
    [node, *preload, "src/main.ts", "watch", config],
    stdin=subprocess.PIPE, stdout=slave, stderr=subprocess.PIPE, env=env,
)
os.close(slave)
signal.signal(signal.SIGALRM, timed_out)
signal.alarm(8)
output = bytearray()


def read_terminal():
    try:
        return os.read(master, 8192)
    except OSError as error:
        if error.errno != errno.EIO:
            raise
        return b""  # The last slave descriptor closed.


try:
    if pending:
        if child.stderr.readline() != b"observing\n":
            raise AssertionError("watch did not start an observation")
        child.send_signal(getattr(signal, name))
        delivered = (name + "\n").encode()
        if child.stderr.readline() != delivered:
            raise AssertionError("watch did not acknowledge the first " + name)
        child.send_signal(getattr(signal, name))
        # A default signal exit closes stderr before the second acknowledgement.
        if child.stderr.readline() == delivered:
            child.stdin.write(b"observe\n")
            child.stdin.flush()
    else:
        while b"\x1b[J" not in output:
            chunk = read_terminal()
            if not chunk:
                raise AssertionError("watch exited before its first draw")
            output.extend(chunk)
        child.send_signal(getattr(signal, name))
    for chunk in iter(read_terminal, b""):
        output.extend(chunk)
    print(json.dumps({
        "code": child.wait(),
        "output": output.decode(),
        "diagnostic": child.stderr.read().decode(),
    }))
finally:
    signal.alarm(0)
    if child.poll() is None:
        child.kill()
        child.wait()
    os.close(master)
