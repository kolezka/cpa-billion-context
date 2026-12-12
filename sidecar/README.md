# Paired Bili runtime

The [native executor](../plugin/README.md) connects CLIProxyAPI to a local Bili process. This directory builds the paired runtime from `billion-context@0.1.219` for use with the executor and the optional [Management Center panel](../panel/). The npm version identifies the Bili dependency, not the plugin release.

| Artifact | Digest for the 0.1.219 build |
| --- | --- |
| Upstream npm `dist/` tree (`managed-release.mjs digest`) | `sha256:eb88cb50df35695a908a101d08fa2b66695e6ed773c6c5ec92e11045d36769ce` |
| Paired `dist/` tree | `sha256:be9f42e303d5c40cc96b8bc182203e9487290891ffbb473be3c62c9506aad88d` |
| Managed launcher | `0432b44667eac99d9e66aabbec11f8b30793d4b91fdad8ad5c5ab0c04de03b10` |
| Served panel HTML | `74c1d344823fc9b255b714d0a2d5ff8ee9e9f237707f1517b3e3d4311fde131e` |

On the plugin’s streaming Messages route, a thinking-only `end_turn` gets one retry. If the retry also returns no visible text or tool call, Bili sends the client an error instead of reporting success. Two consecutive rounds of failed `decompress` calls also stop with an error if the second produces no new failure. Requests without the plugin turn header keep their previous behavior.

From the repository root with Node 24, build a new entry offline from the official package:

```sh
sidecar/build-entry.sh /path/to/billion-context/dist /scratch/paired-dist
```

The destination's parent must exist and the destination must not. This produces a patched `dist/` tree, not a full release: keep the original package and its platform-specific dependencies, assemble the tree into a **new** package tree, and verify the operator's manifest before activation. To build the optional container instead, use `docker build sidecar`. The image does not authorize remote administration or mount private keys by default.

The [management guide](NATIVE-MANAGEMENT.md) describes the mTLS boundary and file-only `security.adminRelay` opt-in. [Managed releases](MANAGED-RELEASES.md) documents the operator-pinned store and upgrade/rollback fixtures. [Model policy](NATIVE-MODEL-POLICY.md) describes the pinned callback profile; `test/fixtures/model-policy.json` is **not** production config. Hosts, service definitions, private keys, managed store provisioning and real pricing do not belong in this repository.
