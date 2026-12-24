// Replace an entire signed bundle in one filesystem operation. The caller
// stages on the destination volume and owns the displaced bundle on success.
#include <stdio.h>
#include <string.h>

int main(int argc, char **argv) {
    if (argc != 4) return 2;
    unsigned int mode;
    if (!strcmp(argv[1], "swap")) mode = RENAME_SWAP;
    else if (!strcmp(argv[1], "create")) mode = RENAME_EXCL;
    else return 2;
    if (renamex_np(argv[2], argv[3], mode) == 0) return 0;
    perror(argv[3]);
    return 1;
}
