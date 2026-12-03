/*
 * dudu-boot — minimal supervisor that launchd runs for the dudu LaunchAgent.
 *
 * Why this exists
 * ---------------
 * `dudu` may keep its dataRoot on iCloud Drive (`~/Library/Mobile Documents`),
 * which macOS gates behind TCC "Full Disk Access". A launchd job without that
 * grant does not merely get EPERM: `node`'s readdir() *blocks forever* inside
 * the FileProvider. Granting FDA to the system-wide `/bin/bash` fixes it but is
 * far too broad — every launchd job whose responsible process is bash inherits
 * full disk access.
 *
 * So we ship this tiny, auditable helper and grant FDA to *only this binary*.
 * TCC attributes access to the responsible process; launchd designates the job's
 * main process as responsible for its descendants, so bash/node started by this
 * helper inherit the grant, while bash started anywhere else does not.
 *
 * Critical detail: we must NOT exec-replace ourselves, or the process image
 * (and with it the TCC identity) would become bash again. We fork, stay alive as
 * the supervisor, forward signals, and mirror the child's exit status so
 * launchd's KeepAlive/ThrottleInterval semantics keep working.
 *
 * Build: cc -O2 -Wall -Wextra -o .bin/dudu-boot native/dudu-boot.c
 */

#include <errno.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/wait.h>
#include <unistd.h>

#define CHILD_INTERPRETER "/bin/bash"

static pid_t child_pid = -1;

static void handle_termination(int signo) {
  /* Keep it async-signal-safe: only kill(2) is called. */
  pid_t pid = child_pid;
  if (pid > 0) {
    kill(pid, signo);
  }
}

int main(int argc, char **argv) {
  if (argc < 2) {
    fprintf(stderr, "usage: %s <script> [args...]\n", argv[0]);
    return 2;
  }

  struct sigaction sa;
  memset(&sa, 0, sizeof(sa));
  sa.sa_handler = handle_termination;
  sigemptyset(&sa.sa_mask);
  sa.sa_flags = SA_RESTART; /* keep waitpid resumable */
  sigaction(SIGTERM, &sa, NULL);
  sigaction(SIGINT, &sa, NULL);
  sigaction(SIGHUP, &sa, NULL);
  sigaction(SIGQUIT, &sa, NULL);

  /* argv for the child: /bin/bash <script> [args...] */
  char **child_argv = calloc((size_t)argc + 1, sizeof(char *));
  if (!child_argv) {
    perror("calloc");
    return 1;
  }
  child_argv[0] = (char *)CHILD_INTERPRETER;
  for (int i = 1; i < argc; i++) {
    child_argv[i] = argv[i];
  }

  child_pid = fork();
  if (child_pid < 0) {
    perror("fork");
    free(child_argv);
    return 1;
  }
  if (child_pid == 0) {
    execv(CHILD_INTERPRETER, child_argv);
    fprintf(stderr, "dudu-boot: execv(%s) failed: %s\n", CHILD_INTERPRETER, strerror(errno));
    _exit(127);
  }

  int status = 0;
  for (;;) {
    pid_t waited = waitpid(child_pid, &status, 0);
    if (waited == child_pid) break;
    if (waited < 0 && errno == EINTR) continue;
    if (waited < 0) {
      perror("waitpid");
      return 1;
    }
  }

  if (WIFEXITED(status)) {
    return WEXITSTATUS(status);
  }
  if (WIFSIGNALED(status)) {
    return 128 + WTERMSIG(status);
  }
  return 1;
}
