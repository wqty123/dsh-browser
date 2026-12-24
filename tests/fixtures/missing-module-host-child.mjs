// Fake Electron host that fails to resolve a missing package like issue #524.
process.stderr.write('App threw an error during load\n')
process.stderr.write("Error [ERR_MODULE_NOT_FOUND]: Cannot find package '@deepseek-ai/dsh-error' imported from /opt/dsh-builtin-browser/lib/browser/types.js\n")
setInterval(() => {}, 1000)
