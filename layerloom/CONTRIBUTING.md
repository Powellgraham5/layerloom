# Contributing to Layerloom

Bug reports and pull requests are welcome, whatever your experience level.

## Report a design that converts badly

Open an issue with:

- the HTML or SVG file, or the smallest piece of it that shows the problem
- a screenshot of the result in Figma
- the screen width you chose, and which options were on

Please remove private or client content first. Issues are public.

## Change the code

1. Edit the files in `src/`, or `code.js`. Don't edit `ui.html` by hand, because it is generated.
2. Run `node build.js`.
3. Run the tests as described in the README. They compare each sample with its converted layers.
4. Try your change in the Figma desktop app, because the tests only simulate Figma.
5. Open a pull request that says what changed and why.

If you fix a design that used to convert badly, add a small version of it to `test/` so it stays fixed.
