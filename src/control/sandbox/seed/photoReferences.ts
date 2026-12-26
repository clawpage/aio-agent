/**
 * The photo skill's reference files (references/<name> next to its SKILL.md): what SKILL.md links to for one kind of
 * photo or problem, so the skill itself stays short. Model-facing, English; first written from the owner's own notes
 * of 2026-10-29, checked against the bundled LightCraft and extended from published tutorials and official ID rules.
 */
export const PHOTO_REFERENCES: Record<string, string> = {
  "workflow-and-quality.md": /* i18n-exempt: model-facing, Chinese trigger words */ `# Workflow and quality review

Read for any 精修/专业修图, a set of photos, or when a first result does not look clearly better. Source numbers refer to
[sources.md](sources.md).

## Order of decisions

This is the order to decide in, not LightCraft's internal pipeline. Change one problem at a time and stop when it looks right.

1. **Read the original**: orientation, size, what the phone already did (HDR, sharpening, smoothing), which highlights and
   shadows still hold detail. The histogram is a hint, not a score: snow, silhouettes, stage lights and speculars are
   allowed to clip. [A1]
2. **Purpose**: a record (ID photo, product color, a keepsake) stays true; a portrait or landscape may take a style.
   Unstated: natural look, original framing, nothing added or removed.
3. **White balance** before anything else, on the main light. Pick a neutral that still has detail (a light grey or
   off-white wall, a grey shirt) with \`--wb-pick X,Y\`; never pure white, a reflection, a colored bounce or skin. Under
   mixed light keep the background's own warmth or coolness. Neutral is not always best for portraits: a little warmth
   (\`--warmth 0.1–0.3\`) is a choice. [A2, A8, S35]
4. **Exposure from the subject's mid-tones**, then highlights, shadows, whites, blacks. Do not crush everything grey and
   then pull shadows hard: that brings out noise and halos. [A1, A9]
5. **Local light** only when the global result is right for one part and wrong for another (a dark face against snow, a
   bright sky over a good foreground): \`--local\`. [A3, S16]
6. **Color**: HSL changes hit everything of that color (orange is also wood and sunsets, red is also lips and clothes,
   blue is also denim and shadows). Look at what else shares the color before moving a mixer slider. [S1, S7]
7. **Detail**: noise reduction before sharpening; sharpen real edges only (\`detail.sharpenMasking\`). [S20, S21]
8. **Style last** (\`--look\`, color grading), and only as far as the subject and the time of day allow.

## LightCraft auto: when to turn it off

retouch starts from LightCraft's auto settings. Auto aims for a "correct" mid exposure, so it:
- darkens bright scenes (snow, beaches, a well-exposed landscape) and can make them grey and dull;
- brightens dusk, night, stage and candle light toward daytime.

Use \`--manual\` (start from the photo as shot) when the original's exposure is already right, for night and dusk, and for
a set that must match. Compare the result with the original every time; if auto made it worse, redo with \`--manual\`.

## Review at three scales

1. **Phone size**: subject, mood, colors, distractions. Does it look clearly better than the original?
2. **100 %** (crop with Python to look): eyes, skin texture, hair, fabric, noise, banding, heal seams, cut-out edges.
   200–300 % only to find a defect; judge it again at 100 %.
3. **The specific risk**: faces and hands for people, lines for buildings, color and labels for products, edges on dark
   and light grounds for a new background, consistency for a set.

Claim only what you looked at. \`check\` measures face detail, not taste, edges or identity; a photo where no face was
found is not thereby fine.

## A set of photos

- Same light, same scene: one set of options for all of them (a shell loop), then look at each.
- Exposure or light differs (indoor vs outdoor, front-lit vs backlit): group them and give each group its own options;
  \`--manual\` plus the same \`--develop\` values keeps colors consistent, auto adapts exposure per photo.
- Never copy local masks or heal spots from one photo to another: subjects move. [S36]
- Never use one photo (or its result) as pixels for another.

## Output

- Full-size JPEG (retouch writes quality 95, full color detail, sRGB with LightCraft's profile). PNG only for a
  transparent or lossless request, never a full-size delivery.
- Changing the DPI number adds no detail; upscaling is not retouching.
- Prints: screen and paper match only on calibrated equipment; do not promise it.
- Open the saved file again before delivering: orientation, size, edges, sky gradients, JPEG blocks, skin.

## Situations to test your decision against

| Input or feedback | Right decision |
|---|---|
| Baby in natural light | no adult skin softening, whitening or clarity; keep the fine hair |
| Dusk landscape | \`--manual\`; do not turn it into daytime; no skin softening |
| Dark people, good sky | \`--local people\` or \`faces\`, not more global exposure |
| Highlights lost in a JPEG, RAW available | try the RAW (see [lightcraft-controls.md](lightcraft-controls.md)) before saying it is gone |
| Window light plus tungsten | white balance on the main light, keep the other warm; do not strip all orange |
| Neon night | \`--look night\`, check single-channel clipping, keep the dark |
| White clothes on white, new background | check the clothing edge, never erode the whole outline |
| "Only the shadows" | keep everything else; change only that option |
| Glass bottle, jewelry | keep text, reflections, transparency; no opaque cut-out |
| Indoor and outdoor shots in one set | group them, options per group |
`,
  "scene-playbook.md": /* i18n-exempt: model-facing, Chinese trigger words */ `# Scene playbook

Read when the photo is one of these kinds. Values are gentle starting points to judge on the result, not presets or
"best" values from the sources. \`R\` means \`python3 /home/gem/.codex/tools/aio-photo/aio-photo.py retouch <original> -o <out>.jpg\`.
Source numbers refer to [sources.md](sources.md).

## Babies, children, family

- Goal: soft, natural, with volume; the expression, fine hair, lashes, catchlights, creases and natural redness stay.
- Skin: usually no softening; if wanted \`--soften 0.1–0.25\`. Never adult values, never clarity or texture plus on babies.
- Red patches: \`--develop mixer.red.sat=-8 --develop mixer.red.lum=5\` (moves all reds, so check clothes and lips).
  Yellowish skin: a slight magenta tint (\`--develop wb.tint=5\`) or \`mixer.orange.sat=-5\`, checked against a neutral white.
  Never present an edit as a health judgement (jaundice is for a doctor). [S22]
- Fix only what is clearly a flaw: a scratch, a milk spot, a crumb (\`--heal\`). Birthmarks and moles stay. [S23]
- Adults and the baby in one frame: the baby's skin decides \`--soften\`; keep the hands that hold the baby whole.
- Example: \`R --soften 0.2 --look bright\`

## Adult portraits, couples, groups

- Main light and overall skin tone first, then local fixes ([local-retouch.md](local-retouch.md)).
- Skin too orange or green-orange: a small \`mixer.orange.sat=-5…-10\` and \`mixer.orange.hue=-5\` (toward red); larger
  pushes look painted. [S1]
- Every person has their own skin tone and light; do not make all faces the same.
- Eyes and teeth: leave them unless asked; never bright white eyes or teeth (they look fake, and changing how someone
  looks needs their consent). [S6, S8]
- Background separation: \`--local background light.exposure=-0.2\` or \`effects.clarity=-10\`, or a slightly cooler
  background (\`wb.temp=-300\`) against warm skin. [S1]
- Example: \`R --soften 0.35 --look warm --blemishes\`

## Backlit, window light

- Decide first: an intended silhouette, or a face that is really too dark.
- Lift the face, not the sky: \`--local faces light.exposure=0.3–0.6 light.shadows=20\` (or \`people\`). Keep the rim light.
- Check the lifted shadows for colored noise and a grey face; dark areas with no detail stay dark. [S15]
- Example: \`R --manual --local faces light.exposure=0.5 light.shadows=20 --develop light.highlights=-30\`

## Landscapes, sea, sunsets, haze

- Pick the subject (light, ridge, clouds, water, foreground) and keep the time of day.
- If the original is well exposed, \`--manual\`: auto darkens bright landscapes and turns them grey.
- Sky: \`--local top=0.35–0.5 light.highlights=-30…-50 mixer.blue.sat=10 mixer.blue.lum=-10\` (fades out by that share of
  the height; people are left out). Check that ridges, trees and buildings at the horizon do not darken in a band; lower
  F if they do. [S16]
- Foreground: \`--local bottom=0.3 light.shadows=20 wb.temp=200\`. [S16]
- Sunset glow: keep the warmth; exposure down to protect the sky, shadows and blacks up; the sun disc may stay clipped. [S15]
- Dehaze sparingly (5–15): it adds contrast and saturation fast and removes the air between near and far. Haze and fog
  may stay. [S17]
- Sea: keep reflections and texture, not everything deep blue. Foliage: no fluorescent green.
- Example: \`R --manual --develop effects.dehaze=8 --develop color.vibrance=10 --local top=0.35 light.highlights=-35 mixer.blue.sat=12 mixer.blue.lum=-10\`

## Night, low light, stage, stars

- \`--look night\` (starts from the photo as shot, holds lights back, cleans noise). Keep the dark sky, light colors and
  black level; lift only the subject.
- Noise: color noise first (\`detail.nrColor\` 25–50), then luminance (\`detail.nrLuminance\` 15–35); more turns skin and
  stone to wax. Sharpen lightly with masking after. Judge at 100 % and at fit. [S20, S21]
- Stars, hair, window frames and signs are detail, not noise. Motion blur and missed focus cannot be fixed.
- Mixed light: white balance on the subject's light; tame a second cast with a mixer saturation cut on that color. [S19]

## Snow, white clothes, high-key

- White should be bright and still hold texture. Auto tends to make snow grey: try \`--manual --develop light.whites=10\`.
- Snow shadows may be blue; do not bleach everything neutral. [A2]

## Products, food, flowers

- True color, material, outline and labels come first; no \`--soften\`. Keep labels and text unless the user asks. [S18]
- \`--look clean\`; white balance from a grey card or a white plate (\`--wb-pick\`).
- Dust, crumbs and specks: \`--heal\`. A pure white backdrop: \`--subject any --background plain --color #FFFFFF\` (look
  at the cut-out: glass, jewelry and liquids are partly transparent and do not cut out cleanly). [S34]
- Food: keep wet highlights, no orange meat or neon greens. Flowers: check red channel clipping instead of adding saturation.
- Crop for a listing: \`--crop 1:1\` or \`--crop 4:5\`.

## Indoors, architecture

- Keep the relation between window light and lamps; a white wall need not turn blue.
- Lines and perspective: retouch does not straighten (it would change the framing check). Say so if asked; do not warp
  rooms or furniture.

## Pets, fur, feathers

- No skin softening. Keep eyes, nose, whiskers, fur direction and markings; black fur not grey, white fur not clipped.
- New background: \`--subject any\`; check ears, tail and whiskers in the cut-out preview.

## Black and white, film, explicit styles

- Only on request or when the user agreed to a style. \`--look mono\` builds black and white from the photo's own colors;
  judge the tonal separation, not just the lack of color.
- \`--look film\`: matte blacks, cool shadows and warm highlights, less saturation, fine grain. Intended grain is not noise.
- A style never hides an exposure or retouching flaw.

## New backgrounds and edge rework

Read [background-compositing.md](background-compositing.md).
`,
  "local-retouch.md": /* i18n-exempt: model-facing, Chinese trigger words */ `# Local retouching: skin, spots, dodge and burn, stains

Read when automatic softening leaves visible blemishes or redness, when light should follow the face, or when the user
asks to clean a stain off clothes. Light and color always come from LightCraft's development of the original; local
work only decides where.

## Decide what the problem is

Look at the face at 100 % first. Blemishes, redness and rough texture are different problems with different tools; pores
on the nose, stubble, moles and freckles are not blemishes. Removing too much detail looks unnatural; keep what makes the
person who they are. [S11, S12]

| Problem | Tool |
|---|---|
| Rough texture overall | \`--soften 0.3–0.5\` (adults), 0.1–0.25 (babies); never above 0.7 |
| A few spots (spots, scratches, crumbs) | \`--blemishes\` (LightCraft finds small dark or red round spots on faces and heals them) or \`--heal X,Y,R\` for each spot you saw |
| Redness on cheeks or nose | \`--develop mixer.red.sat=-8…-15\` with \`mixer.red.lum=+5\`; it moves every red, so check lips and clothes |
| Uneven light on the face | dodge and burn with \`--local\` (below) |

\`--soften 0.6\` does not fix spots or redness; it is a different problem, not a stronger setting.

## Heal spots

- \`--blemishes [0..100]\` (50 by default): at most 6 spots per face; faces smaller than about 160 px wide and faces with
  many candidates (stubble, freckles) get none. The output lists the spots under \`lightcraft.blemishes\`; look at them.
- \`--heal X,Y,R\` (repeatable, pixels in the original; R at most 2 % of the long edge): find the spot by cropping the
  original with Python at 100 %, then give its centre and a radius just covering it. LightCraft heals from the best
  matching skin nearby.
- Never heal moles that identify someone, freckles, scars the user did not ask about, or features (eyes, lips, brows).
- Check every healed spot at 100 %: texture continues, no smudge, no repeated pattern. Then run \`check\`.

## Dodge and burn, gently

Follow the light the photo already has: brighten what is already lit (forehead, nose bridge, cheekbone), darken what is
already shadowed (under the jaw, beside the nose). A highlight on the wrong side looks wrong even when nobody can say why.
Dodge more than burn; heavy burning looks muddy. Build up small changes; the result should be hard to spot next to the
original. [S9, S10]

- A face too dark against its surroundings: \`--local faces light.exposure=0.2–0.5 light.shadows=10–25\`.
- A spot of light on the subject (a vignette in reverse): \`--local radial=X,Y,R light.exposure=0.2\` (full inside R/2,
  fading to nothing at 1.5 R, pixels in the original).
- Subject separation: \`--local background light.exposure=-0.2\` (people kept).
- No reshaping: nothing makes a face slimmer, a nose smaller or eyes bigger.

## Stains on clothes or hats

- First \`--heal\` small marks (it keeps the fabric's texture, folds, seams, printed or embroidered text).
- A larger stain heal cannot fix: remove it with image_generate in the same attempt, for **that object alone**
  (markup around the stain, image_generate, merge; SKILL.md "Changing the content of one part"), so only the stain's
  area is AI-made. Never on faces, skin, hair or hands; text and embroidery must match the
  original; tell the user which part is AI-made. Then run \`check\` on the final photo.

## After the user corrects you

"The hat is fine, the skin is not": keep what was approved and redo only the skin. Every new development still starts
from the original; never feed the previous result back in. Compare original, new version and the previous one at 100 %
where it changed.
`,
  "looks-and-grading.md": /* i18n-exempt: model-facing, Chinese trigger words */ `# Looks and color grading

Read when the user asks for a style (暖色, 胶片感, 日系, 清新, 高级感, 黑白, 夜景, 商业风) or a look needs tuning. A style comes
after the photo is corrected (white balance, exposure); grading cannot fix a wrong white balance and cannot take
saturation away. [S2]

## The built-in looks (\`--look\`)

| Look | What it sets (LightCraft controls) | For |
|---|---|---|
| bright | exposure +0.2, shadows +30, highlights −25, vibrance +10 | dark people, 调亮 |
| clear | dehaze +12, clarity +8, blacks −8, vibrance +12 | haze, 通透, 去灰 |
| sky | highlights −70, whites −15, blue sat +15 / lum −15, dehaze +8 | a bright sky that still has detail |
| warm | white balance +350 K, vibrance +8, orange sat −6 / lum +6, gold highlights (hue 40, sat 10), clarity −5 | warm, soft portraits, 暖色 |
| film | matte curve (blacks lifted to 5 %, whites eased to 96 %), cool shadows (hue 200, sat 12), warm highlights (hue 42, sat 10), saturation −10, fine grain 12 | 胶片感, 复古 |
| clean | whites +12, blacks −6, vibrance +6, clarity +6, dehaze +3, sharpening 35 with masking 40 | products, food, catalog portraits, 商业风 |
| mono | black and white mixed from the photo's own colors, contrast +12, clarity +6 | 黑白 |
| night | starts from the photo as shot; highlights −45, shadows +20, blacks −8, noise reduction (luminance 25, color 40), light sharpening | night, low light |

Any \`--develop\` value replaces the look's value for that control; \`--warmth\` and the other nudges add on top. Judge the
result: a look is a starting point, and one strength does not fit every photo.

## Grading by hand (\`grading.*\`)

- Hue wheels: shadows, midtones, highlights, global; \`sat\` 5–15 is already visible, 20+ is strong. [S2]
- Choose hues already in the photo, or complementary pairs (cool shadows ~200–220 with warm highlights ~35–50). [S2]
- \`grading.blending\` (50): lower keeps shadow and highlight colors apart, higher mixes them. \`grading.balance\`: negative
  counts more of the photo as shadow. [S2]
- Warm sunset or portrait: orange (hue ~35–45) in highlights and midtones, a slight highlight luminance lift; leave the
  shadows uncolored, only darker. [S15]
- Film: lift the black point with a curve (the film look's \`develop.curve\`), lower saturation, complementary tones in
  moderation, grain last and judged at 100 %. [S13, S14]
- Clean commercial: neutral white balance from a grey or white reference, colors checked against the product, no grain,
  no colored grading. [S7, S18]
- Skin must still look like skin after grading: check faces at 100 % and keep \`grading.highlights.sat\` low on portraits.

## Black and white

\`--look mono\` uses LightCraft's automatic mix from the photo's colors. To change how a color turns grey, add
\`--develop bw.<red|orange|yellow|green|aqua|blue|purple|magenta>=±N\` (e.g. \`bw.orange=10\` brighter skin, \`bw.blue=-20\`
darker sky; foliage is mostly yellow and green, so darken it with both, e.g. \`bw.yellow=-40 bw.green=-40\`). Judge tonal separation between subject and background, not just the absence of color.
`,
  "background-compositing.md": /* i18n-exempt: model-facing, Chinese trigger words */ `# New backgrounds and clean edges

Read before changing a background (\`--background smooth|studio|plain|<picture>\`) and whenever an edge, a white speck or
a floating person needs rework. The people, expressions, hands, clothes, props and framing always come from the original;
light and color from LightCraft; cut-outs and masks may use Pillow/OpenCV. Never redraw people. A halo, seam or edge that
retouch's own options below do not clear is marked (markup, outside faces) and blended by image_generate, then merged, never
patched with your own blur or stretch scripts; then the flaw review in SKILL.md.

## Keep the work in layers

- Keep the background picture, the people mask, edge fixes and shadow as separate files in the task's \`.tmp/\`. When
  the user points at one thing ("the shadow", "the sleeve", "white dots"), redo that layer only and keep what was approved.
- Every new composite still takes the people's pixels from the original (developed by retouch), never from the last result.
- A new background must match the light direction, color temperature, camera height, scale, depth of field and floor
  perspective. An AI-made empty backdrop (no people) is fine for \`--background <picture>\`; say it is AI-made. [A6]

## Diagnose before fixing the edge

Three different failures; feathering or blurring more fixes none of them:

1. **Wrong mask shape**: a missing hat brim, a changed sleeve, lost fingers or a cord, a piece of old background still
   attached.
2. **Color contamination**: the outline is right but old background color sits in it (white specks, a bright rim, grain).
3. **No ground contact**: a clean outline, but the person floats, or the floor gets a few separate grey blobs.

Automatic cut-outs can leave light background crumbs without any warning. Look at the \`cutout\` preview every time.

## Mask and edge color

- Walk the outline against the original: hat brim, glasses and cords, below the ears, neck, collar, both cuffs, trouser
  hems, between fingers, socks. White clothes against a light backdrop need special care at corners and folds; never
  erode the whole outline to make it cleaner.
- Remove isolated pieces of old background first, then attached ones. Never "keep only the largest region": several
  people, separate pieces of clothing and small props would be deleted.
- Attached light fragments: remove them only near the confirmed edge, judged by the original background's color and
  position there; never delete "everything light" (white shirts, glasses frames, embroidery, nails, real highlights).
  Thresholds and coordinates belong to this photo only.
- Contaminated edge color: fix the color, not just the alpha. In a narrow band, extend the color of trusted pixels just
  inside the same object outward, then anti-alias. Hard edges (a brim, a collar) stay hard; hair and thin cords keep a
  soft partial transparency. Decontaminate only where contamination is confirmed. [A5]
- Keep transitions narrow and smooth at full size; a fixed feather in pixels is not right for every resolution.
- Blend in one color space (retouch works in sRGB); premultiplied alpha used as straight alpha makes dark or light rims.
  Glass, hair and reflective objects are not fully opaque.

## Shadows and contact

- A contact shadow belongs under what touches the ground (hands, seat, hem, soles); parts higher up cast softer, lighter
  shadow in the scene's light direction. A few elliptical grey blobs or one band under the lowest point look fake.
- When the original floor is simple and its real shadow separable, keep its contact geometry as a soft darkening layer on
  the new floor; when materials or light differ a lot, rebuild it.
- Check hands, both feet and the hem for contact, and the shadow for continuity: no black edge, no heavy patch, no floating.

## Before delivering

1. Whole photo: light direction, depth, scale, floor perspective, contact.
2. Put the cut-out on a dark and on a contrasting plain color (inspection images only, not delivered) and walk the whole
   outline: dark shows white specks and halos, the other shows holes and dark leftovers.
3. Every outline segment at 100 %; cords, cuffs, fingers at 200–300 % to locate, then judge at 100 % again; isolated and
   attached specks alike, not only the spot the user mentioned.
4. Back on the final background: every fixed segment and the shadow, against the original and the previous version.
5. \`check <original> <final>\`; deliver only with \`ok: true\` and your own look passing. The face score says nothing about
   edges or taste.
`,
  "id-photos.md": /* i18n-exempt: model-facing, Chinese trigger words */ `# ID and passport photos (证件照)

Read whenever the user wants a passport, visa, ID or 证件照 photo. The rules come from the authorities' own pages
([sources.md](sources.md), read 2026-10-31); rules change, so tell the user to confirm with the office they apply to.

## What every authority says

Almost all of them want the photo **unaltered**: no retouching, filters, composites or AI. So for an ID photo retouch:
- only frames and sizes the photo by the head-size rule, starting from the photo as shot (no auto, no looks, no
  softening, no heal, no local changes: \`--id-photo\` refuses them);
- may correct light and white balance if the original is too dark or tinted (\`--exposure\`, \`--wb-pick\`; China's visa page
  asks for a natural tone, neither over nor under exposed);
- replaces the background (\`--background plain --color #FFFFFF\`) only when the user accepts that this makes a composite,
  which China ("no alterations, no composite photos"), Schengen consulates and the UK ("unaltered by computer software")
  may reject. Best is a photo taken against a plain light wall, with \`--background keep\`.

Canada forbids any edit, cropping included: do not make Canadian passport photos; tell the user to use the original as
taken by the photographer.

## Specs (\`--id-photo SPEC\`)

| SPEC | Print | Head (chin to top of hair) | Other rules | Output |
|---|---|---|---|---|
| \`us\` | 2 × 2 in (51 × 51 mm) | 1–1 3/8 in (25–35 mm), 50–69 % of the height | plain white or off-white background, no glasses, taken in the last 6 months [S24] | 1200 × 1200 px |
| \`schengen\` | 35 × 45 mm | 32–36 mm (face 70–80 % of the photo) | white or off-white; glasses only if frames do not cover the eyes; not older than 3–6 months [S27, S28] | 827 × 1063 px |
| \`uk\` | 35 × 45 mm (not trimmed from a larger photo) | 29–34 mm | plain cream or light grey, no shadows; digital at least 600 × 750 px, taken in the last month [S25, S26] | 827 × 1063 px |
| \`cn\` | 33 × 48 mm (passport, travel document) | 28–33 mm, head width 15–22 mm; 3–5 mm above the head, at least 7 mm below the chin | white background, color, untinted glasses only [S29] | 390 × 567 px |
| \`cn-visa\` | 33 × 48 mm | as \`cn\` | online upload JPEG at most 354 × 472, 40–120 KB; white or near-white, ears visible [S30, S31, S32] | 354 × 472 px |
| \`1inch\` / \`2inch\` | 25 × 35 / 35 × 49 mm | 60–70 % (convention, no official rule) | common Chinese 一寸/二寸 print sizes | 295 × 413 / 413 × 579 px |

Japan's passport photo (35 × 45 mm, head 34 ± 2 mm) could not be checked on MOFA's page; use \`schengen\` framing only if
the user confirms. US eye-height and digital-size rules could not be checked either.

## Steps

1. The original must show one person facing the camera, the whole head with room above and the shoulders below; a
   turned head, sunglasses or a hat are refused by the rules, not fixed by editing. Say so before cropping.
2. \`retouch <original> -o <task>/<name>-id.jpg --id-photo us\` (add \`--exposure\`/\`--wb-pick\` only if needed, and the plain
   background only if the user agreed to a composite).
3. Read \`idPhoto.headShare\` against \`allowedHeadShare\` and look at the result: the top of the hair as the cut-out found
   it, the chin, the eyes level and open, no shadows on the face. Big hair or a hat brim can mislead the head measure.
4. Check with the crop retouch printed: \`check <original> <result> --crop x0,y0,x1,y1\`.
5. Deliver the JPEG at the spec's pixels (with the right DPI for printing at the stated size); for a print sheet, tile
   copies on a 4 × 6 in page only if asked.
`,
  "lightcraft-controls.md": /* i18n-exempt: model-facing, Chinese trigger words */ `# LightCraft controls and the engine itself

Read when you need a control beyond the common ones in SKILL.md, a RAW or HEIC original, or an export retouch does not
offer. Checked against the bundled LightCraft 0.14.0 (\`controls --json\`, \`commands --json\`, real runs) on 2026-10-31. Do
not update or install another copy for ordinary retouching.

\`\`\`bash
L=/home/gem/.codex/tools/aio-photo/lightcraft-0.14.0/bin/lightcraft-cli
$L controls --json      # every control: id, range, default
$L commands --json      # every command and its parameters
\`\`\`

## Controls (\`--develop ID=VALUE\` sets; \`--local REGION ID=DELTA\` changes from there)

| Control | Range | Gentle start, what to watch |
|---|---|---|
| \`light.exposure\` | −5…5 EV | ±0.1–0.4; a dark subject under a good sky is a \`--local\` job |
| \`light.contrast\` | −100…100 | ±5–15; check skin and shadows |
| \`light.highlights\` | −100…100 | −15…−40 where highlights still hold detail; −60…−80 only for skies and white clothes |
| \`light.shadows\` | −100…100 | +10…+30, more only with noise checked |
| \`light.whites\` / \`light.blacks\` | −100…100 | ±5–15; do not force the histogram to touch both ends |
| \`wb.temp\` | 2000…50000 (K) | as shot ≈ 6500 on a JPEG; \`--warmth 0.1\` ≈ +250. Use \`--wb-pick\` for a neutral |
| \`wb.tint\` | −150…150 | small: green ↔ magenta |
| \`color.vibrance\` / \`color.saturation\` | −100…100 | ±5–10; vibrance is not a skin protector |
| \`effects.dehaze\` | −100…100 | +3…+15; keep the air between near and far |
| \`effects.clarity\` / \`effects.texture\` | −100…100 | landscapes +3…+10; never plus on babies' skin; skin softening is \`--soften\` |
| \`mixer.<red|orange|yellow|green|aqua|blue|purple|magenta>.<hue|sat|lum>\` | −100…100 | small steps; check everything of that color |
| \`grading.<shadows|midtones|highlights|global>.hue\` / \`.sat\` / \`.lum\` | hue 0…360, sat 0…100, lum −100…100 | sat 5–15 is visible; see [looks-and-grading.md](looks-and-grading.md) |
| \`grading.blending\` / \`grading.balance\` | 0…100 (50) / −100…100 | blending 0 keeps the ranges apart; balance left = more counts as shadow |
| \`curve.highlights/lights/darks/shadows\` | −100…100 | the parametric tone curve |
| \`vignette.amount\` (+ midpoint, roundness, feather) | −100…100 | −5…−15 for a quiet edge; never on ID or product photos |
| \`grain.amount\` / \`.size\` / \`.roughness\` | 0…100 | 5–15 for film; judge at 100 % |
| \`detail.nrLuminance\` / \`detail.nrColor\` | 0…100 | 10–30 / 15–40 when there is noise; more turns faces to wax |
| \`detail.sharpenAmount\` | 0…150 | 10–40; phone photos are often sharpened already |
| \`detail.sharpenRadius\` / \`.sharpenDetail\` / \`.sharpenMasking\` | 0.5…3 / 0…100 / 0…100 | masking 40–60 keeps smooth areas (skin, sky) unsharpened |
| \`optics.defringePurple\` / \`optics.defringeGreen\` | 0…20 | only for real fringes; real purple or green objects lose color too |
| \`geometry.*\`, \`crop.angle\` | | change the framing; retouch does not use them (the face check compares unchanged framing) |

\`--soften\` is the wrapper's 0…1 strength (a second development with less texture, mixed in on skin only), not a
LightCraft control.

## What retouch does with LightCraft

Every development runs from the original: auto (unless \`--manual\`), \`--wb-pick\`, the look and \`--develop\` values,
the nudges (\`--exposure\`, \`--warmth\`, \`--contrast\`, \`--saturation\`), then the look's commands (black and white, curve) and
heal spots. Each \`--local\` region is one more development with its changes added, blended in with a soft mask; the
result is sRGB with LightCraft's profile.

## The engine directly (only when retouch cannot)

Use the same binary, one \`run\` per photo (separate runs do not share edits), outputs in the task folder, temporary files
in its \`.tmp/\`; give the run \`XDG_CONFIG_HOME=/home/gem/.codex/tools/aio-photo/lightcraft-config\` so it uses the tool's
own settings.

\`\`\`bash
$L run --import "<original>" develop.auto \\
  mask.add '{"kind":"linear","start":[0.5,0.0],"end":[0.5,0.45],"name":"sky"}' \\
  mask.adjust '{"values":{"exposure":-0.3,"highlights":-30}}' \\
  app.export '{"path":"<task>/<name>.jpg","format":"jpeg","longEdge":0,"quality":95,"colorSpace":"srgb","metadata":"none"}'
\`\`\`

- \`app.export\` defaults to a 3000 px long edge: always pass \`longEdge: 0\` for full size. Formats: jpeg, png, tiff, webp,
  avif, jxl; \`colorSpace: srgb|displayP3|adobeRgb|proPhoto|rec2020\`, \`bitDepth\` 8/16 for png/tiff.
- Masks without models: \`linear\` (\`start\`/\`end\`, normalized), \`radial\` (\`center\`, \`rx\`, \`ry\`, \`angle\`, \`feather\`), \`brush\`,
  \`luminanceRange\`, \`colorRange\`; combine with \`mask.addComponent\` (\`op: add|subtract|intersect\`). \`mask.adjust\` takes
  local keys (\`exposure\`, \`contrast\`, \`highlights\`, \`shadows\`, \`whites\`, \`blacks\`, \`temp\`, \`tint\`, \`texture\`, \`clarity\`,
  \`dehaze\`, \`saturation\`, …), not the global control ids. A linear mask is not a sky mask: it covers mountains and people
  too unless subtracted.
- \`object\` and \`prompt\` masks need the SAM 3 model (about 3.4 GB, Meta's licence, not installed); do not download it.
  \`sky\` and \`subject\` run without it but are rough here: in a test the sky mask also darkened the upper mountains. Look at
  the effect with a strong value first; retouch's own cut-out (\`--local people|background\`) and \`top=F\` are the tested
  ways.
- \`spot.add {mode: heal|clone|fill, points, size}\` (size ≈ the spot's diameter as a share of the long edge);
  \`develop.wbPick {x, y}\`; \`crop.autoStraighten\`, \`geometry.upright {mode}\` change the framing.
- RAW and HEIC: retouch reads with Pillow first; a RAW it cannot open may still develop in LightCraft. Say whether the
  full RAW or only its embedded preview was developed; a preview is not a RAW recovery.

A direct run still needs the face \`check\` and your own look before delivery.
`,
  "sources.md": /* i18n-exempt: model-facing, Chinese trigger words */ `# Sources

The method notes in these references summarize the pages below in our own words; they are not copies. Starting values,
scene choices and review checks are this skill's own judgement unless a source is cited, and a slider value from
Lightroom or Capture One does not carry over one to one to LightCraft. Pages not actually read are not listed as read.

## Tutorials and guides (read 2026-10-31)

- S1 Fstoppers, How to Edit Portrait Skin Tones in Lightroom — https://fstoppers.com/education/how-edit-portrait-skin-tones-lightroom-902830
- S2 Adobe Blog, What is Color Grading in Lightroom? — https://blog.adobe.com/en/publish/2020/10/20/introducing-color-grading
- S6 Digital Photography School, How to Edit Portraits in Lightroom — https://digital-photography-school.com/11-steps-basic-portrait-editing-lightroom-beginners-guide/
- S7 Capture One Blog, Beauty retouch by Michael Woloszynowicz — https://www.captureone.com/blog/portrait-and-beauty-retouching-workflow
- S8 Digital Photography School, How to Whiten Teeth in Lightroom — https://digital-photography-school.com/how-to-whiten-teeth-in-lightroom/
- S9 PHLEARN, Dodge and Burn in Photoshop With Curves — https://phlearn.com/tutorial/how-to-dodge-and-burn-in-photoshop/
- S10 Digital Photography School, The Simple Secrets of Dodging and Burning — https://digital-photography-school.com/more-than-a-vignette-the-simple-secrets-of-dodging-and-burning/
- S11 PHLEARN, Advanced Portrait Retouching in Photoshop — https://phlearn.com/tutorial/advanced-portrait-retouching-photoshop/
- S12 SLR Lounge, Frequency separation in Photoshop: the complete guide — https://www.slrlounge.com/the-many-faces-of-frequency-separation/
- S13 SLR Lounge, Adding a Matte Look in Lightroom — https://www.slrlounge.com/adding-matte-look-lightroom-easy/
- S14 Light Stalking, How To Create The Film Look In Lightroom Without Presets — https://www.lightstalking.com/how-to-create-the-film-look-in-lightroom-without-presets/
- S15 Fstoppers, Raising Blacks for Sunset Glow in Lightroom — https://fstoppers.com/landscapes/why-raising-blacks-can-make-lightroom-sunset-glow-905015
- S16 Adobe Learn, Edit a landscape photo with linear gradient adjustments — https://www.adobe.com/au/learn/lightroom-cc/web/linear-gradient-tool
- S17 Fstoppers, The Good, Bad, and the Ugly of Lightroom's Dehaze Tool — https://fstoppers.com/lightroom/good-bad-and-ugly-lightrooms-dehaze-tool-330394
- S18 Adobe, Product photography: tips and techniques — https://www.adobe.com/creativecloud/photography/type/product-photography.html
- S19 Fstoppers, 3 Ways To Fix Mixed Lighting in Your Photos — https://fstoppers.com/lightroom/3-ways-fix-mixed-lighting-your-photos-574506
- S20 Adobe Blog, Denoise Demystified — https://blog.adobe.com/en/publish/2023/04/18/denoise-demystified
- S21 Digital Photography School, How to Do Noise Reduction in Lightroom — https://digital-photography-school.com/how-to-do-noise-reduction-in-lightroom/
- S22 Digital Photography School, How to Edit Newborn Photos Using Lightroom — https://digital-photography-school.com/how-to-edit-newborn-photo-using-lightroom/
- S23 Fstoppers, How to Retouch Newborn Photography in Photoshop — https://fstoppers.com/education/how-retouch-newborn-photography-photoshop-215176
- S34 Fstoppers, How to Make A Perfect White Background Using Photoshop — https://fstoppers.com/education/how-make-perfect-white-background-within-minutes-using-photoshop-102589
- S35 Digital Photography School, How to Achieve the Perfect White Balance in Lightroom — https://digital-photography-school.com/how-to-achieve-perfect-white-balance-in-lightroom/
- S36 Digital Photography School, 4 Batch Processing Techniques in Lightroom — https://digital-photography-school.com/4-batch-processing-techniques-speed-workflow-lightroom/

## Official ID photo rules (read 2026-10-31)

- S24 U.S. Department of State, DS-82 instructions (04-2025) — https://eforms.state.gov/Forms/ds82_pdf.pdf
- S25 GOV.UK, Photos for passports (digital) — https://www.gov.uk/photos-for-passports
- S26 GOV.UK, Photos for passports: printed photos — https://www.gov.uk/photos-for-passports/photo-requirements
- S27 German Embassy London, Visa FAQ — https://uk.diplo.de/uk-en/02/visa/visa-faq-2442852
- S28 VisaMetric (Germany visas), Photo requirements — https://www.visametric.com/Russia/Germany/en/p/photo-requirements
- S29 Embassy of the PRC in the USA, 护照/旅行证照片规格 — https://us.china-embassy.gov.cn/lsfw/zj/hzlxz/201903/t20190309_5098803.htm
- S30 PRC Consulate General Los Angeles, Photo Requirements for Visa — https://losangeles.china-consulate.gov.cn/eng/visa/chinavisa/201611/t20161122_5421687.htm
- S31 Chinese Visa Application Service Center (Sydney), Photo requirements — https://www.visaforchina.cn/SYD3_EN/qianzhengyewu/jichuzhishi/changjianwenti/355135188537315328.html
- S32 Chinese Visa Application Service Center (Manila), Uploading the photo — https://www.visaforchina.cn/MAN3_EN/qianzhengyewu/jichuzhishi/changjianwenti/164185152103256105.html
- S33 Government of Canada, Passport photos (any alteration, cropping included, is refused) — https://www.canada.ca/en/immigration-refugees-citizenship/services/canadian-passports/photos.html

Could not be read (blocked): travel.state.gov photo pages (the US ban on filters and AI is known only from search
snippets), MOFA Japan, Adobe's Match Total Exposures help page.

## Software makers' documentation (read 2026-10-29 for the owner's first notes)

- A1 Adobe, Lightroom basic edits and the histogram — https://helpx.adobe.com/lightroom/desktop/edit-photos/edit-photos.html
- A2 Adobe, Tone, white balance and grayscale — https://helpx.adobe.com/lightroom-classic/desktop/process-and-develop-photos/image-tone-color.html
- A3 Adobe, Masking — https://helpx.adobe.com/lightroom/desktop/edit-photos/masking.html
- A4 Adobe, Noise reduction, sharpening and lens corrections — https://helpx.adobe.com/lightroom-classic/desktop/process-and-develop-photos/retouch-photos.html
- A5 Adobe, Select and Mask (soft and hard edges, color decontamination) — https://helpx.adobe.com/ee/photoshop/how-to/make-precise-selections-in-select-mask.html
- A6 Adobe Learn, Matching light, color, perspective and scale in composites — https://www.adobe.com/learn/photoshop/web/photography-effects
- A7 Adobe, Color management and output — https://helpx.adobe.com/lightroom-classic/desktop/workspace/color-management.html
- A8 RawPedia, White balance — https://rawpedia.pixls.us/white_balance/
- A9 darktable, Processing workflow — https://docs.darktable.org/usermanual/development/en/overview/workflow/process/
- A10 LightCraft v0.14.0 README and control protocol — https://raw.githubusercontent.com/storytold/lightcraft/v0.14.0/README.md , https://raw.githubusercontent.com/storytold/lightcraft/v0.14.0/docs/control-protocol.md

## Checked on the engine itself

- L1 The bundled LightCraft 0.14.0 (\`controls --json\`, \`commands --json\`) and real runs on 2026-10-31: control ranges,
  heal spot size, white balance pick, black and white, linear masks, the sky mask without a model, sRGB export.
- L2 Edge-cleaning rules the owner approved on real photos (the people's original pixels; isolated and attached specks
  both removed; cords, cuffs and texture protected; contact shadows; outlines checked on dark and contrasting grounds).
  These are the user's standard, not a quote from a tutorial.
`,
};
