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

# only the small ones, which are much quicker
fuzz-small count="500" seed="1":
    bun test/fuzz.ts {{count}} {{seed}} 0 small

# functions in assembler and with chosen registers against the same ones in C
fuzz-registers count="500" seed="1":
    bun test/fuzz.ts {{count}} {{seed}} 0 registers

# macros, #if and #include
fuzz-macros count="500" seed="1":
    bun test/fuzz.ts {{count}} {{seed}} 0 macros

# sprintf, formats computed at run time, load addresses
fuzz-formats count="500" seed="1":
    bun test/fuzz.ts {{count}} {{seed}} 0 formats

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

# the next patch version in package.json; commit it as "release: X.Y.Z"
bump:
    npm version patch --no-git-tag-version

# push the tag vX.Y.Z from a clean master: publish.yml then publishes to npm (RELEASING.md)
tag:
    git diff --quiet HEAD && git fetch -q origin && test "$(git rev-parse HEAD)" = "$(git rev-parse origin/master)"
    git tag "v$(node -p 'require("./package.json").version')"
    git push origin "v$(node -p 'require("./package.json").version')"

# the browser playground in playground/; rk86.ru/cc serves a copy (rk86-js: just update-cc)
build-playground:
    bun run build:playground

# serve the playground at http://localhost:8734
serve-playground: build-playground
    cd playground && python3 -m http.server 8734
