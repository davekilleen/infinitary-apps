#include <errno.h>
#include <fcntl.h>
#include <unistd.h>

static int failed(void) {
  unsigned char error = (unsigned char)errno;
  while (write(4, &error, 1) < 0 && errno == EINTR) {}
  return 126;
}

int main(int argc, char **argv) {
  if (argc < 2) return 125;
  /* Git must not inherit either control pipe. An exec error still reaches the runner. */
  if (fcntl(4, F_SETFD, FD_CLOEXEC) < 0) return failed();

  /* Only the helper can release the gate, and it does so after the app records our PID. */
  char permission;
  ssize_t count;
  do count = read(3, &permission, 1); while (count < 0 && errno == EINTR);
  if (count < 0) return failed();
  if (count != 1 || permission != '1') return 125;
  close(3);
  execvp(argv[1], argv + 1);
  return failed();
}
