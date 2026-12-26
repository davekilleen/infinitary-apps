# The Linux git start helper

`src/core/workspace/gitHelper.integration.test.ts` exercises the helper's real entry, bundled with Vite and forked under Node.
It uses real git and a disposable project host on loopback that accepts connections without answering.
The Linux-only home-move case keeps a helper ready while checking that the caller receives git's process number synchronously.
A Linux crash case holds the PID announcement back and checks that the native launch gate exits without executing git when the helper dies.
The file uses the default 5 s budget per case.
