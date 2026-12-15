// Puts the other files in src/ inside src/ui.html, because Figma loads one HTML file.
// Run: node build.js
const fs = require('fs');
const path = require('path');
const read = (f) => fs.readFileSync(path.join(__dirname, f), 'utf8');
fs.writeFileSync(path.join(__dirname, 'ui.html'), read('src/ui.html').replace('/*__EXTRACT__*/', () => read('src/design.js') + read('src/motion.js') + read('src/extract.js')));
console.log('Built ui.html');
