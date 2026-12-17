# Give the studio your own branding

Growth After Headcount is the example in this repository. You can change the name, artwork, colors, host name and waiting-room copy to suit your show. Make the edits below in your own copy of the source. The artwork appears in the studio interface. The original recordings and combined video exports have no studio watermark.

## 1. Change what guests see

| Change | Edit |
| --- | --- |
| Show name | In [public/index.html](public/index.html), edit the page title and the text inside `#coverButton`. The sample title spans two lines with `<br>` and `<b>`. Update the `alt` text on both cover images and the `aria-label` values on the cover button, camera-off heading and cover dialog. Keep the existing IDs. |
| Cover | Replace [public/GAH-Revenue.webp](public/GAH-Revenue.webp) with your own WebP. The example is 1024 × 1536. Keeping the filename lets all existing references work. For a different shape, update the width and height on both images and see the example below. |
| Icon | Replace [public/terminal.svg](public/terminal.svg). The browser tab and the studio header share this icon. |
| Colors | In [public/studio.css](public/studio.css), change the `:root` variables. `--accent` sets the primary buttons, links and typing effect. `--bg`, `--surface` and `--ivory` control the base colors. Match `theme-color` in the HTML and the colors inside the SVG. |
| Host name | Change the default in `signIn()` in [public/welcome.js](public/welcome.js) and in `init()` in [public/app.js](public/app.js) for the local studio. Search for `Haris` to catch the personalized joke too. |
| Entrance | In [public/index.html](public/index.html), edit the command in `#buildText`. The prompt, command and graph are decorative. The form works while the command types and the line climbs. Remove the `data-terminal` attribute from `.welcomeArt` to skip this sequence and show your cover on its own. |
| Greetings and waiting room | In [public/welcome.js](public/welcome.js), edit `greetings` for the guest form and `quips` for the waiting room. The example has 22 greetings and 29 jokes. Each list shuffles independently. Keep at least one nonempty string in each list. Guests who prefer reduced motion see the finished artwork and a static line. |

If you rename the image file, update both image paths in [public/index.html](public/index.html), both background images in [public/studio.css](public/studio.css) and the image match in `prepareGuestPage()` in [server.js](server.js). That function prepares the temporary phone test page.

## 2. Adapt the artwork to your cover

The example uses a portrait cover. The phone layout crops the title near the top, and the camera-off screen uses two different areas of the same image. Check `.welcomeArt img`, `.slate:before` and `.slate .coverType` in [public/studio.css](public/studio.css) after changing the cover.

For a **square cover**, a simple alternative is to show the full image and use real text when the camera is off. For example, for a show called *The Field Notes*, save your square WebP under the existing filename and update both images’ dimensions. In [public/index.html](public/index.html), change `<div class="welcomeArt" data-terminal>` to `<div class="welcomeArt">` and replace the empty heading inside `.slateCopy` with the following.

```html
<h2 class="coverType">The Field Notes</h2>
```

Append these rules to [public/studio.css](public/studio.css). They remove the portrait crop, make the phone cover smaller and use a mint accent.

```css
:root {
  --accent: #70deb8;
}

.welcomeArt img {
  width: 100%;
  height: 100%;
  object-fit: contain;
  transform: translate(-50%, -50%);
  mask-image: none;
}

@media (max-width: 740px) {
  .welcomeArt {
    aspect-ratio: 2 / 1;
  }
}

.slate::before {
  display: none;
}

.slate .coverType {
  width: auto;
  aspect-ratio: auto;
  background: none;
  mask-image: none;
  font-size: clamp(18px, 5cqw, 54px);
  line-height: 1.05;
  overflow-wrap: anywhere;
}
```

To change the jokes, replace the entire `quips` array in [public/welcome.js](public/welcome.js). Short lines work best on small phones.

```js
export const quips = [
  'One last mic check…',
  'The cat has the good chair.',
  'Looking for the unmute button…'
]
```

## 3. Preview your changes

1. Save your files. The server reads the interface at startup. Between sessions, stop your local server and run `npm start` again. For a hosted copy, rebuild from `deploy/` with `docker compose up -d --build --no-deps app`.
2. Open [http://127.0.0.1:4197/](http://127.0.0.1:4197/) for a local preview. Check the header, cover dialog and camera-off screen. In **Remote** mode, use **Copy Mac-only test link** from an open room in a second browser profile to preview the guest form.
3. On your hosted copy, open the main address from a phone. Check the guest form, wait for two messages, then let the guest in. A room-specific link skips the waiting room.
4. Run `npm run test:welcome` with Chrome installed. The [browser test](test/welcome.js) reads your greetings, jokes and accent color. It checks the animation order, layout, reduced motion and reconnect behavior.

## Keep existing recordings accessible

Use your own domain and generate your own credentials with the [hosting guide](deploy/README.md). Files under `public/` are served to visitors. Keep passwords, tokens, private invitations, recordings and `deploy/private/` out of public files and Git.

Leave internal identifiers such as `gah-recordings` and the `GAH` value in `/api/config` alone when changing the design. The browser uses the first to find saved recordings and the Mac launcher uses the second to recognize the studio. Finish any pending uploads before moving an existing installation to a different address.

[Back to the README](README.md)
