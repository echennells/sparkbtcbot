# sparkbtcbot (name-reservation stub)

**The real package is [`sparkbtcbot-skill`](https://www.npmjs.com/package/sparkbtcbot-skill).**

This package exists for one reason: `sparkbtcbot-skill`'s CLI bin is named
`sparkbtcbot`, and `npx` falls back to fetching a registry package by that name
when no local bin is found (wrong directory, package not installed). Before this
stub existed, that fallback name was unregistered — anyone could have claimed it
and had their code run at wallet-bootstrap time. Now the fallback lands here: a
program that prints where you went wrong and exits 1. It never touches wallets,
seeds, or the network.

```bash
# what you actually want:
npm install sparkbtcbot-skill
npm exec --no -- sparkbtcbot <command>
```

## License

MIT. Provided as is, without warranty of any kind: see [`LICENSE`](./LICENSE)
for the full text.

## Publishing (maintainers)

This stub should almost never change. To publish a new version, bump the
version in `package.json`, push it to `main`, and run the repo's **Publish stub**
workflow by hand (`.github/workflows/publish-stub.yml`). It publishes with npm
trusted publishing and provenance, so no npm token exists anywhere. It is
deliberately NOT wired into the tag-triggered publish workflow: its version is
independent of `sparkbtcbot-skill`, and a repeat version would fail the real
release. Only the first version, 0.1.0, was published by hand.
