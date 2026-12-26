default: check test

install:
    bun install

check:
    bunx tsc --noEmit --noUnusedLocals --noUnusedParameters

test:
    bun test

# random programs against the host C compiler: 1000 take about 45 s
fuzz count="1000" seed="1":
    bun test/fuzz.ts {{count}} {{seed}}

# compile a program into out/
build file:
    bun bin/rk86-cc.ts {{file}} -l -v -o out/{{file_stem(file)}}.rk

examples:
    for f in examples/*.c; do just build $f; done

# compile and run in the terminal emulator
run file: (build file)
    bunx rk86 out/{{file_stem(file)}}.rk

# speed, features and correctness next to Morozov's C8080 (RK86CC-vs-C8080.md);
# without a path only rk86-cc is measured
compare c8080="":
    C8080={{c8080}} bun bench/kernels.ts
    C8080={{c8080}} bun bench/features.ts
    C8080={{c8080}} bun bench/conformance.ts 1
    C8080={{c8080}} bun bench/conformance.ts 2
    C8080={{c8080}} bun bench/conformance.ts 2 240 7 long
