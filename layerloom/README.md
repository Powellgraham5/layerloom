# Layerloom

![Layerloom turns HTML and SVG into editable Figma layers](assets/layerloom-cover.png)

Layerloom is a free, open-source Figma plugin that turns HTML and SVG into editable Figma layers, with auto-layout, styles and animation. There is no account and no import limit, and the plugin never uploads your designs.

It is made for designs that come out of AI tools as HTML, such as Claude, but works with any self-contained page.

![The Layerloom window, with a list of designs and a live preview](assets/layerloom-window.png)

## Install

1. Download this folder and unzip it.
2. Open the **Figma desktop app** and any design file.
3. Go to **Plugins > Development > Import plugin from manifest** and choose `manifest.json`.
4. Run it from **Plugins > Development > Layerloom**.

## Use

1. Drop in `.html`, `.svg` or `.zip` files, or paste code. You can add several screens at once.
2. Check the preview. Click a design in the list to switch between them.
3. Check the screen width. Each design has its own, shown beside its name. New designs start at mobile and switch to desktop if they clearly don't fit a phone.
4. If the preview says the design needs JavaScript, turn it on. Only do this with code you trust.
5. Leave **Bring in animations** on if you want the design's motion as well.
6. Click **Convert to layers**. To play the animation, switch Figma's toolbar to **Motion**.

Try it with the files in `examples/`.

For the cleanest result, ask your AI tool for:

> One self-contained HTML file with the CSS inside it and images embedded. Use flexbox for layout and fonts that are available in Figma.

## What comes through

- Auto-layout from flexbox, grid, tables and normal page flow, with Fixed, Hug and Fill sizing
- Editable text, including mixed styles in one paragraph and gradient text
- Fills, gradients, borders, corner radius, shadows, blur, opacity and rotation
- Icons and SVG files as editable vectors
- Colour and text styles for anything used more than once, named after the design's own CSS variables where it has them. Matching styles already in your file are reused
- Animations as editable keyframes in Figma Motion: movement, rotation, scale, opacity, size and colour, with their timing, delays and easing
- Claude Design exports (`.dc.html`), with JavaScript turned on
- Tap states: what a button opens (a menu, a sheet, another tab) comes in as its own frame, linked with prototype taps so Present mode works like the design. Close buttons link back
- Fades (CSS masks), dot and grid patterns
- Embedded images, form fields, list bullets and `::before` / `::after` decorations

## Current limits

- Repeated elements are not turned into components.
- Tap states go one tap deep, for up to 20 buttons per design. Taps that need a real server (sign-in, loading data) show nothing new and are skipped.
- If a design keeps its images in separate files, drop those files in as well, or drop the whole `.zip`. Images linked from websites are downloaded, if the site allows it.
- Claude Design pages that are split across several component files are not supported yet. Single screens are.
- Fonts that Figma doesn't have are swapped, and the plugin tells you which.
- Highlights behind words inside a wrapping paragraph are dropped so the text stays in one layer.
- Animations: hover effects, scroll effects, 3D movement, motion inside an icon or drawing, and anything drawn frame by frame with JavaScript are not converted. Endless loops are repeated to fill one timeline of up to 20 seconds.
- Figma Motion is in beta, so its plugin support may change.
- Repeating stripes, skew and 3D transforms are skipped.
- Elements that overlap in unusual ways keep fixed positions inside their own frame.

## How it works

`src/extract.js` lets the browser lay the page out, then reads each element's final style and position. It works out auto-layout from where things landed, so it doesn't need to understand every CSS layout method. `code.js` builds the result with Figma's plugin API.

| File | Purpose |
|---|---|
| `src/design.js` | Opens `.zip` files, puts separate files back into a page, and fills in Claude Design pages |
| `src/extract.js` | Turns a rendered page into a tree of layers |
| `src/motion.js` | Reads animations and turns them into keyframes |
| `src/ui.html` | The plugin window |
| `code.js` | Builds the layers inside Figma |
| `ui.html` | Generated. Run `node build.js` after changing anything in `src/` |
| `test/run.js` | Converts sample designs against a stand-in for Figma and compares the pixels, including during animations |

To run the tests:

```
npm i --no-save playwright react@18 react-dom@18 @babel/standalone @tailwindcss/browser
npx playwright install chromium
node test/run.js
```

The plugin asks for access to all websites because a design can link to images, fonts and code libraries anywhere. The plugin itself never uploads your designs. If you turn on a design's JavaScript, that code can also reach the internet, so only do this for designs you trust.

## Contributing

Found a design that converts badly? That is the most useful thing you can send. See [CONTRIBUTING.md](CONTRIBUTING.md).

## Licence

MIT. See `LICENSE`.

Layerloom is an independent project. It is not made or endorsed by Figma or Anthropic.
