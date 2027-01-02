# Changelog

What is different in each version. Versions before 0.9.7 have only their tags.

## 0.9.9

### When you update

If you use a token and want to keep showing private repositories, name them in `GITVIZ_REPOS`, together with the others
that you want to see.

### Changed

- With `GITVIZ_REPOS=*`, private repositories are left out, also when the token can read them. What was stored of them is
  deleted in the first round after the update.

## 0.9.8

### When you update

Nothing to do: no setting has changed.

### Changed

- The city behind the start page lives: stars twinkle, windows go on and off, and the water glints. It rests while you
  work in another window, and stands still when your device asks for less motion.

## 0.9.7

### When you update

Nothing to do: no setting has changed.

### Fixed

These are about histories that are shortened, by a limit on the number of commits or by a start date:

- The files that were there before the first commit shown no longer look like the work of its author.
- When there are too many of these older files to show them, a merge no longer removes a file that is still in the
  repository.

And for every history:

- When a link can't be loaded, the picture of the repository before it no longer stays on the screen.

### Changed

- A history that begins with very many files needs less memory in the browser.
