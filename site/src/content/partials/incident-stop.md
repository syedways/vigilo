For the local exercise, press Ctrl+C in both terminals. To repeat it,
restart the Python server to reset its counter and use a new temporary
directory. When you've finished with the history, check the value of
`trial` and remove only the disposable files from the second terminal.

```sh
printf '%s\n' "$trial"
```

If this is the `/tmp/vigilo-trial.…` directory you created, run the
following after stopping Vigilo.

```sh
rm -- "${trial:?}/vigilo.toml" "$trial/vigilo.db"
rmdir -- "$trial"
```
