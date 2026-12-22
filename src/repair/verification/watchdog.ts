// The detached command owns this process group. If the verifier is abruptly
// killed, stop the command and its ordinary descendants rather than leaving
// workers running against a disposable tree. The test runner also preloads
// this file in its own child processes; those don't own the group.
const owner = Number(process.env.AFTERSHOCK_VERIFY_OWNER);
if (Number.isSafeInteger(owner) && owner > 1 && (process.ppid === owner || process.ppid === 1)) {
  const check = () => {
    if (process.ppid !== owner) process.kill(0, 'SIGKILL');
  };
  check();
  setInterval(check, 200).unref();
}
export {};
