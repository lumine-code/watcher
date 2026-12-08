#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <linux/fs.h>
#include <stdio.h>
#include <sys/syscall.h>
#include <unistd.h>

int main(int argc, char **argv) {
  if (argc != 3) return 2;
  if (syscall(SYS_renameat2, AT_FDCWD, argv[1], AT_FDCWD, argv[2],
              RENAME_EXCHANGE) == 0) return 0;
  if (errno == ENOSYS || errno == EOPNOTSUPP || errno == EINVAL) return 77;
  perror("renameat2(RENAME_EXCHANGE)");
  return 1;
}
