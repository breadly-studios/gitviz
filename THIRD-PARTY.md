# What comes from others

GitViz itself is under the [GNU AGPL 3.0 or later](LICENSE). Everything below
can be used together with it.

## In this repository

| What | Where | License |
| --- | --- | --- |
| [Overpass and Overpass Mono](https://github.com/RedHatOfficial/Overpass), Latin subsets | `web/breadly/fonts/` | SIL Open Font License 1.1, in [OFL.txt](web/breadly/fonts/OFL.txt) |
| [UI Colors](https://iamsajid.com/ui-colors/) by Sajid: names and formula of the green palette | `web/breadly/breadly.css` | MIT |

The other pictures, the logo and the style sheets are our own. The idea of
showing a history this way comes from [Gource](https://gource.io); no code of it
is in here.

## Installed by the build

Nothing of this is in the repository. `docker compose build` downloads it.

| What | License |
| --- | --- |
| Python | PSF-2.0 |
| git, from Debian | GPL-2.0-only |
| uv, only while building | Apache-2.0 or MIT |

GitViz starts git as a separate program and has no Python or JavaScript packages.

**If you pass on a built image**, you also pass on git and the rest of Debian.
Their licenses then apply to you, among them the duty to offer the source code
of the GPL parts. That is why this project publishes only its source and no
image.
