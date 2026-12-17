#include <mach-o/dyld.h>
#include <limits.h>
#include <stdio.h>
#include <stdlib.h>
#include <libgen.h>
#include <unistd.h>

int main(int argc, char **argv) {
    char executable[PATH_MAX], absolute[PATH_MAX];
    uint32_t length = sizeof(executable);
    if (_NSGetExecutablePath(executable, &length) || !realpath(executable, absolute)) return 1;
    if (chdir(dirname(absolute)) || chdir("../Resources")) return 1;
    char **args = calloc(argc + 2, sizeof(char *));
    if (!args) return 1;
    args[0] = "./runtime/node";
    args[1] = "desktop.mjs";
    for (int i = 1; i < argc; ++i) args[i + 1] = argv[i];
    execv(args[0], args);
    perror("Cannot start bundled Node.js");
    return 1;
}
