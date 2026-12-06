#include <errno.h>
#include <libproc.h>
#include <limits.h>
#include <poll.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/stat.h>
#include <unistd.h>

static int print_process_directory(const char *argument) {
  char *end;
  errno = 0;
  long pid = strtol(argument, &end, 10);
  if (errno || *end || pid <= 0 || pid > INT_MAX) return 1;

  struct proc_vnodepathinfo paths;
  int bytes = proc_pidinfo((int)pid, PROC_PIDVNODEPATHINFO, 0, &paths, sizeof(paths));
  if (bytes != sizeof(paths)) return 1;

  const struct vnode_info_path *cwd = &paths.pvi_cdir;
  size_t length = strnlen(cwd->vip_path, sizeof(cwd->vip_path));
  if (cwd->vip_path[0] != '/' || length == sizeof(cwd->vip_path)) return 1;

  struct stat directory;
  if (stat(cwd->vip_path, &directory) == -1 || !S_ISDIR(directory.st_mode) ||
      (uint32_t)directory.st_dev != cwd->vip_vi.vi_stat.vst_dev ||
      directory.st_ino != cwd->vip_vi.vi_stat.vst_ino) return 1;

  return fwrite(cwd->vip_path, 1, length, stdout) == length && fflush(stdout) == 0 ? 0 : 1;
}

int main(int argc, char *argv[]) {
  if (argc < 3) return 1;
  if (argc == 3 && strcmp(argv[1], "--cwd") == 0) return print_process_directory(argv[2]);

  // Attach the inherited slave directly. Reopening its path can block after the master closes.
  if (ioctl(STDIN_FILENO, TIOCSCTTY, 0) == -1) return 1;
  struct pollfd terminal = { .fd = STDIN_FILENO, .events = POLLIN };
  if (poll(&terminal, 1, 0) == -1 || (terminal.revents & (POLLHUP | POLLERR | POLLNVAL))) return 1;

  const char *directory = argv[1];
  if (*directory && chdir(directory) == -1) return 1;
  execvp(argv[2], argv + 2);
  return 1;
}
