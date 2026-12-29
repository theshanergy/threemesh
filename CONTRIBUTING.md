# Contributing to ThreeMesh

Thanks for helping improve ThreeMesh. Focused bug fixes and features that fit the local-first browser modeler are welcome.

## Before you start

- Search existing issues and pull requests before opening a duplicate.
- Open an issue before a large feature or architectural change so the approach can be discussed.

## Development workflow

1. Fork the repository and create a branch from `master`.
2. Make a focused change and keep unrelated formatting out of the diff.
3. Run the project checks.

   ```sh
   npm ci
   npm run type-check
   npm test
   npm run build
   ```

4. Run `npm run test:browser` with a local Chrome installation and exercise the affected workflow in a current desktop browser. Geometry changes should be checked with undo/redo, save/open, and nested component editing where relevant.
5. Open a pull request that explains the behavior change, the reasoning behind it, and how it was verified.

Use `npm run bench` and `npm run profile` for performance-sensitive changes. The [benchmark guide](docs/architecture-review.md#reproducing-the-measurements) explains how to run the same driver against a baseline checkout and how to compare private assets without adding them to the repository.

Do not commit `node_modules/`, `dist/`, credentials, personal model files, or generated editor state. Production dependencies should be justified in the pull request and committed with the corresponding `package-lock.json` update.

## Code style

- Preserve the existing TypeScript and React conventions in the surrounding file.
- Keep geometry operations deterministic and immutable.
- Validate untrusted file data before it reaches the scene store or renderer.
- Prefer shared model operations over editing Three.js scene objects directly.
- Update the README when a change affects setup, file compatibility, privacy, or user-facing behavior.

By submitting a contribution, you agree that it may be distributed under the repository's MIT License.
