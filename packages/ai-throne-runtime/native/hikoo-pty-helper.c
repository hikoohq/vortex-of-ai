#define _POSIX_C_SOURCE 200809L
#define _DEFAULT_SOURCE
#define _DARWIN_C_SOURCE

#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <poll.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>
#ifdef __linux__
#include <pty.h>
#else
#include <util.h>
#endif

static volatile sig_atomic_t stopping, child_exited;

static void on_signal(int sig) {
    if (sig == SIGCHLD) child_exited = 1;
    else stopping = 1;
}

static unsigned short clamp(long value, int min, int max) {
    return (unsigned short)(value < min ? min : value > max ? max : value);
}

static struct winsize size(long cols, long rows) {
    return (struct winsize){ .ws_col = clamp(cols, 20, 500), .ws_row = clamp(rows, 5, 200) };
}

static void signal_group(pid_t child, int sig) {
    /* During startup setsid() may not have created the group yet. */
    if (kill(-child, sig) == -1 && errno == ESRCH) kill(child, sig);
}

static void stop_group(pid_t child) {
    signal_group(child, SIGHUP);
    signal_group(child, SIGTERM);
    for (int i = 0; i < 50 && !child_exited; i++) {
        nanosleep(&(struct timespec){ .tv_nsec = 10000000 }, NULL);
    }
    signal_group(child, SIGKILL);
}

static void control_line(int master_fd, pid_t child, const char *line) {
    long cols, rows, sig;
    char extra;
    if (sscanf(line, "R %9ld %9ld %c", &cols, &rows, &extra) == 2) {
        struct winsize ws = size(cols, rows);
        ioctl(master_fd, TIOCSWINSZ, &ws);
    } else if (sscanf(line, "K %9ld %c", &sig, &extra) == 1 && sig > 0 && sig <= INT_MAX) {
        signal_group(child, (int)sig);
    }
}

struct block { char bytes[8192]; size_t pos, end; };

static int read_block(int fd, struct block *block) {
    ssize_t count = read(fd, block->bytes, sizeof(block->bytes));
    if (count < 0 && (errno == EINTR || errno == EAGAIN)) return 0;
    if (count <= 0) return -1;
    block->pos = 0;
    block->end = (size_t)count;
    return 1;
}

static int write_block(int fd, struct block *block) {
    ssize_t count = write(fd, block->bytes + block->pos, block->end - block->pos);
    if (count < 0 && errno != EINTR && errno != EAGAIN) return -1;
    if (count > 0) block->pos += (size_t)count;
    return 0;
}

static void relay(int master_fd, int ctrl_fd, pid_t child) {
    struct block input = {0}, output = {0};
    int stdin_fd = STDIN_FILENO, pty_fd = master_fd, group_stopped = 0;
    int stalled = 0;
    char line[64];
    size_t used = 0;
    while (!stopping) {
        if (child_exited && !group_stopped) {
            kill(-child, SIGKILL);
            group_stopped = 1;
        }
        int sending = input.pos < input.end && !child_exited;
        int receiving = output.pos < output.end;
        struct pollfd fds[] = {
            { receiving && !sending ? -1 : pty_fd, (short)((receiving ? 0 : POLLIN) | (sending ? POLLOUT : 0)), 0 },
            { sending || child_exited || pty_fd < 0 ? -1 : stdin_fd, POLLIN, 0 },
            { ctrl_fd, POLLIN, 0 },
            { receiving ? STDOUT_FILENO : -1, POLLOUT, 0 },
        };
        int ready = poll(fds, 4, child_exited && !receiving ? 0 : 50);
        if (ready < 0 && errno == EINTR) continue;
        if (ready < 0 || (ready == 0 && group_stopped && (!receiving || ++stalled >= 10))) break;
        if (fds[2].revents & POLLIN) {
            char bytes[256];
            ssize_t count = read(ctrl_fd, bytes, sizeof(bytes));
            if (count <= 0 && !(count < 0 && errno == EINTR)) break;
            for (ssize_t i = 0; i < count; i++) {
                if (bytes[i] == '\n') {
                    if (used < sizeof(line)) {
                        line[used] = '\0';
                        control_line(master_fd, child, line);
                    }
                    used = 0;
                } else if (used < sizeof(line)) {
                    line[used++] = bytes[i];
                }
            }
        }
        if (fds[2].revents & (POLLHUP | POLLERR | POLLNVAL)) break;
        if (fds[3].revents) {
            size_t before = output.pos;
            if (write_block(STDOUT_FILENO, &output) < 0) break;
            if (output.pos > before) stalled = 0;
        }
        if (!receiving && fds[0].revents & (POLLIN | POLLHUP | POLLERR)) {
            if (read_block(pty_fd, &output) < 0) pty_fd = -1;
        }
        if (sending && fds[0].revents & POLLOUT && write_block(pty_fd, &input) < 0) input.pos = input.end;
        if (fds[1].revents && read_block(stdin_fd, &input) < 0) stdin_fd = -1;
        if (group_stopped && pty_fd < 0 && output.pos == output.end) break;
    }
    if (!group_stopped) stop_group(child);
}

static int startup_failed(int fd, int status) {
    if (write(fd, "!", 1) < 0) {}
    return status;
}

int main(int argc, char **argv) {
    if (argc < 6 || strcmp(argv[4], "--") != 0) return startup_failed(STDERR_FILENO, 2);
    char *end;
    long control = strtol(argv[3], &end, 10);
    if (control < 3 || control > INT_MAX || *end) return startup_failed(STDERR_FILENO, 2);
    int ctrl_fd = (int)control, master_fd, slave_fd;
    struct winsize ws = size(strtol(argv[1], NULL, 10), strtol(argv[2], NULL, 10));
    if (fcntl(ctrl_fd, F_SETFD, FD_CLOEXEC) < 0 || openpty(&master_fd, &slave_fd, NULL, NULL, &ws) < 0)
        return startup_failed(STDERR_FILENO, 125);
    if (fcntl(master_fd, F_SETFD, FD_CLOEXEC) < 0 ||
        fcntl(master_fd, F_SETFL, O_NONBLOCK) < 0 || fcntl(STDOUT_FILENO, F_SETFL, O_NONBLOCK) < 0)
        return startup_failed(STDERR_FILENO, 125);
    struct sigaction signals = { .sa_handler = on_signal, .sa_flags = SA_NOCLDSTOP };
    sigemptyset(&signals.sa_mask);
    if (sigaction(SIGCHLD, &signals, NULL) < 0 || sigaction(SIGHUP, &signals, NULL) < 0 ||
        sigaction(SIGTERM, &signals, NULL) < 0 || signal(SIGPIPE, SIG_IGN) == SIG_ERR)
        return startup_failed(STDERR_FILENO, 125);

    /* Command stderr goes to the PTY. This pipe reports failure before exec and
       reaches EOF without data when the command starts. */
    int startup_fd = fcntl(STDERR_FILENO, F_DUPFD_CLOEXEC, 3);
    if (startup_fd < 0) return startup_failed(STDERR_FILENO, 125);
    pid_t child = fork();
    if (child < 0) return startup_failed(STDERR_FILENO, 125);
    if (child == 0) {
        close(master_fd);
        close(ctrl_fd);
        signal(SIGPIPE, SIG_DFL);
        signal(SIGHUP, SIG_DFL);
        signal(SIGTERM, SIG_DFL);
        signal(SIGINT, SIG_DFL);
        if (setsid() < 0 || ioctl(slave_fd, TIOCSCTTY, 0) < 0 || ioctl(slave_fd, TIOCSWINSZ, &ws) < 0 ||
            dup2(slave_fd, 0) < 0 || dup2(slave_fd, 1) < 0 || dup2(slave_fd, 2) < 0)
            _exit(startup_failed(startup_fd, 126));
        if (slave_fd > 2) close(slave_fd);
        execvp(argv[5], argv + 5);
        _exit(startup_failed(startup_fd, 127));
    }

    close(startup_fd);
    close(STDERR_FILENO);
    close(slave_fd);
    relay(master_fd, ctrl_fd, child);
    close(master_fd);
    close(ctrl_fd);
    int status;
    while (waitpid(child, &status, 0) < 0) {
        if (errno != EINTR) return 125;
    }
    if (WIFSIGNALED(status)) {
        int sig = WTERMSIG(status);
        signal(sig, SIG_DFL);
        raise(sig);
        return 128 + sig;
    }
    return WEXITSTATUS(status);
}
