---
'@fuzdev/fuz_app': patch
---

fix: two states of a bootstrapped server that nothing reported are logged at `warn` at boot: no live account holds the keeper role, by the new `warn_on_missing_keeper`, and a leftover bootstrap token file that the server refuses to read, such as a symlink or one with an open mode. A `BootstrapTokenStore` of your own should throw an error whose `code` is `'ENOENT'` when there is no file, or a bootstrapped server warns of one
