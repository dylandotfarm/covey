"""Run one command in a pty, for covey's `!` commands.

Node has no pty of its own, and `node-pty` is a native module, which covey
does not ship. This helper uses only the Python standard library, so it needs
no build step. The daemon starts it once for each `!` command:

    python3 covey-pty.py COLS ROWS PROGRAM [ARG ...]

The pipes:

- fd 0, from the daemon: the bytes the reader typed. They go to the pty.
- fd 1, to the daemon: the bytes the program wrote to the pty.
- fd 3, from the daemon: control lines, `resize COLS ROWS`, `hup` and `kill`.
- fd 4, to the daemon: event lines, `mode cooked|noecho|raw` and
  `exit CODE SIGNAL`.

`mode` is how covey knows what the program does with the keyboard. `noecho`
is a password prompt: the terminal reads a line and shows none of it. `raw`
is a program that reads each key itself and draws its own screen, such as
`claude` or `vim`. Covey reads `raw` as "this program can draw what the
reader types", and then keeps none of its output.
"""

import errno
import fcntl
import os
import select
import signal
import struct
import sys
import termios


def set_size(fd, cols, rows):
    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))


def mode_of(fd):
    try:
        lflag = termios.tcgetattr(fd)[3]
    except termios.error:
        return None
    if not lflag & termios.ICANON:
        return "raw"
    if not lflag & termios.ECHO:
        return "noecho"
    return "cooked"


def write_all(fd, data):
    while data:
        n = os.write(fd, data)
        data = data[n:]


def start(argv, cols, rows):
    master, slave = os.openpty()
    set_size(slave, cols, rows)
    pid = os.fork()
    if pid == 0:
        try:
            os.close(master)
            os.setsid()
            # On Linux the first terminal a session leader opens becomes its
            # controlling terminal. macOS wants the ioctl.
            if hasattr(termios, "TIOCSCTTY"):
                try:
                    fcntl.ioctl(slave, termios.TIOCSCTTY, 0)
                except OSError:
                    pass
            for fd in (0, 1, 2):
                os.dup2(slave, fd)
            os.closerange(3, 1024)
            for sig in (signal.SIGINT, signal.SIGQUIT, signal.SIGTERM, signal.SIGHUP, signal.SIGPIPE):
                signal.signal(sig, signal.SIG_DFL)
            os.execvp(argv[0], argv)
        except OSError as e:
            os.write(2, ("covey: %s: %s\r\n" % (argv[0], e.strerror)).encode())
        os._exit(127)
    return pid, master, slave


def send(pid, sig):
    # The group, and the process as well: a hang-up that arrives before the
    # child has called setsid() finds no group by that id yet.
    for kill in (os.killpg, os.kill):
        try:
            kill(pid, sig)
        except OSError:
            pass


def hang_up(pid):
    send(pid, signal.SIGHUP)
    send(pid, signal.SIGCONT)


def main():
    cols, rows = int(sys.argv[1]), int(sys.argv[2])
    pid, master, slave = start(sys.argv[3:], cols, rows)
    events = os.fdopen(4, "w", buffering=1)
    # The daemon going away is a hang-up, as closing a terminal window is.
    signal.signal(signal.SIGTERM, lambda *_: (hang_up(pid), os._exit(143)))
    signal.signal(signal.SIGPIPE, signal.SIG_DFL)
    control = b""
    mode = None
    watched = [master, 0, 3]
    status = None
    while status is None:
        now = mode_of(slave)
        if now and now != mode:
            mode = now
            events.write("mode %s\n" % mode)
        ready, _, _ = select.select(watched, [], [], 0.1)
        if master in ready:
            try:
                data = os.read(master, 65536)
            except OSError as e:
                if e.errno != errno.EIO:
                    raise
                data = b""
            if data:
                write_all(1, data)
        if 0 in ready:
            data = os.read(0, 65536)
            if data:
                write_all(master, data)
            else:
                watched.remove(0)
        if 3 in ready:
            data = os.read(3, 4096)
            if not data:
                watched.remove(3)
                hang_up(pid)
            control += data
            while b"\n" in control:
                line, control = control.split(b"\n", 1)
                words = line.decode().split()
                if words[:1] == ["resize"] and len(words) == 3:
                    # The kernel sends SIGWINCH to the program for us.
                    set_size(master, int(words[1]), int(words[2]))
                elif words[:1] == ["hup"]:
                    hang_up(pid)
                elif words[:1] == ["kill"]:
                    send(pid, signal.SIGKILL)
        done, st = os.waitpid(pid, os.WNOHANG)
        if done:
            status = st
    # The program ended. What it wrote just before is still in the pty.
    os.set_blocking(master, False)
    while True:
        try:
            data = os.read(master, 65536)
        except OSError:
            break
        if not data:
            break
        write_all(1, data)
    if os.WIFSIGNALED(status):
        events.write("exit - %s\n" % signal.Signals(os.WTERMSIG(status)).name)
    else:
        events.write("exit %d -\n" % os.WEXITSTATUS(status))
    events.flush()


if __name__ == "__main__":
    main()
