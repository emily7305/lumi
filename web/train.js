/* Lumi, Train LoRA tab: a 5-step wizard around trainer.py.
   Uses helpers from app.js: $, $$, esc, api, LS, models, comfy, gallery, ollamaOnce, splitThink, generateImages,
   openLightbox, loadLoraList, studioLoras, imgLoras, showView, STUDIO_TOKEN, QWEN, BUILTIN, MODEL_TYPES, RECIPES,
   recipeForFamily, recipeFilesFor. */
'use strict';
(() => {

let info = { engines: {}, job: null };
let proj = null;          // { name, meta, images: [{file, caption, size}] }
let step = 1;
let plan = null;
let poll = 0;
const dims = {};          // file -> [w, h]
// The model types a LoRA can be trained for, in card order. files: 'ckpt' trains from one checkpoint file,
// 'unet' from one image model file (the trainer fetches the rest once: dl), 'qwen' from the Qwen Image files
// picked on the Images tab. eng: the trainer (trainer.py FAMILIES). speed: time per step next to SDXL at
// 1024 px; load: extra seconds to load the model. prose: captions and test prompts in plain sentences.
const TRAIN_TYPES = {
  sdxl: { blurb: 'Best for anime & illustration. Fast: ~5–15 min.', eng: 'onetrainer', files: 'ckpt', guess: /illustrious/i },
  pony: { blurb: 'Cartoon and anime styles, with score tags. Fast: ~5–15 min.', eng: 'onetrainer', files: 'ckpt', guess: /pony/i },
  noobai: { blurb: 'Anime, knows many characters. Standard or v-prediction. Fast: ~5–15 min.', eng: 'onetrainer', files: 'ckpt', guess: /noob/i },
  sd15: { blurb: 'Older and light, with many styles to build on. Fastest: ~3–8 min.', eng: 'onetrainer', files: 'ckpt', guess: /sd[-_ ]?v?1[-_.]?5|sd15/i, speed: 0.35 },
  sd35: { blurb: 'Reads plain sentences, good at layout and text. Slower: ~40–90 min.', eng: 'onetrainer', files: 'ckpt',
    guess: /sd[-_ ]?3[._]?5(?!.*large)|sd35(?!.*large)/i, speed: 1.3, load: 180, prose: true,
    ownFile: false,
    dl: 'the official SD 3.5 Medium model from Hugging Face (stabilityai/stable-diffusion-3.5-medium), about 16 GB, and trains on that, because the usual sd3.5_medium file has no text readers of its own. If your file has full-size text readers built in, it is used instead and only small settings files are downloaded.',
    dlNote: 'Before you start, accept the licences on the stable-diffusion-3.5-medium and stable-diffusion-3-medium-diffusers Hugging Face pages and put your Hugging Face token in the Hugging Face Token box on OneTrainer\u2019s model tab.' },
  flux1: { blurb: 'Photoreal and art, follows long prompts. Works with FLUX.1 dev and schnell. Slow: ~1–2 h.', eng: 'onetrainer', files: 'unet',
    guess: /flux.?1.?dev(?!.*kontext)/i, speed: 2.5, load: 300, prose: true,
    dl: 'FLUX.1 dev\u2019s text readers and colour decoder from Hugging Face (black-forest-labs/FLUX.1-dev), about 10 GB.',
    dlNote: 'Before you start, accept the licence on that Hugging Face page and put your Hugging Face token in the Hugging Face Token box on OneTrainer\u2019s model tab.' },
  chroma: { blurb: 'Built on FLUX.1, open to many styles. Slower: ~30–60 min.', eng: 'onetrainer', files: 'unet',
    guess: /chroma/i, speed: 1, load: 240, prose: true,
    dl: 'Chroma\u2019s text reader and colour decoder from Hugging Face (lodestones/Chroma1-HD), about 10 GB.' },
  zimage: { blurb: 'Photoreal and art, reads plain sentences. Works with Z-Image and Turbo. Slower: ~30–60 min.', eng: 'onetrainer', files: 'unet',
    guess: /z.?image(?!.*turbo)/i, speed: 1.2, load: 240, prose: true,
    dl: 'Z-Image\u2019s text reader and colour decoder from Hugging Face (Tongyi-MAI/Z-Image), about 8 GB.' },
  qwen21: { blurb: 'Photoreal, text, complex scenes. Slower: ~1–3 h. Weaker at anime styles.', eng: 'aitoolkit', files: 'qwen', prose: true },
};
const FAM = Object.fromEntries(Object.keys(TRAIN_TYPES).map(f => [f, MODEL_TYPES[f].label]));
const ckptFam = f => TRAIN_TYPES[f]?.files === 'ckpt';
const unetFam = f => TRAIN_TYPES[f]?.files === 'unet';
const fileFam = f => ckptFam(f) || unetFam(f);   // trains from the one file picked in step 1
const byEpochs = f => TRAIN_TYPES[f]?.eng === 'onetrainer';   // OneTrainer counts passes; ai-toolkit counts steps
const imgUrl = f => `/api/train/img/${encodeURIComponent(proj.name)}/${encodeURIComponent(f)}?t=${encodeURIComponent(STUDIO_TOKEN)}`;
const THUMB_W = 384;   // width of the small cached previews in grids; the lightbox still opens the full picture
const thumbUrl = f => imgUrl(f) + '&w=' + THUMB_W;
const thumbOf = u => u.startsWith('/files/') ? u + (u.includes('?') ? '&' : '?') + 'w=' + THUMB_W : u;
const post = (action, body = {}) => api('/api/train/do', { json: { action, ...body } });

// ==== What a LoRA can learn: one entry per card in step 1, in the order shown.
// cls: what the "What is it" box does. need = must be filled in, optional = may stay empty, none = hidden,
//      part = hidden; the body part picked under the cards (PARTS) is used instead.
// teach: how the vision model is told what the LoRA learns. tip: step 2 note. focus: default AI review focus.
// cap: caption instructions; captions leave out what the LoRA learns, so the trigger word takes it on.
// test: a random test scene [sentence for Qwen, tags for SDXL]. clsInScene: the scene already names the class word.
const pick = a => a[Math.floor(Math.random() * a.length)];
const art = w => /^(a|an|the)\s/i.test(w) ? w : (/^[aeiou]/i.test(w) ? 'an ' : 'a ') + w;
const CAP_END = 'Output only the caption, nothing else.';
// Every card but Style: without this the trigger word would learn how the training pictures are drawn, too.
const CAP_ART = `Also name the picture's art style or medium in a few words (for example anime, watercolor, 3d render, photo, sketch, pixel art), so the trigger word doesn't learn the style.`;
// Short random test prompts, as ready-made scenes so subject and place always fit together.
const RP = {
  // style LoRAs: a whole scene, with a different subject each time so the style shows on its own
  scenes: [['a fox curled up in a snowy forest', 'fox, snow, forest'], ['a young woman reading in a cozy cafe', '1girl, reading, cafe, indoors'],
    ['an old man feeding pigeons in a park', 'old man, pigeons, park'], ['a sleepy cat on a sunny windowsill', 'cat, sleeping, windowsill, sunlight'],
    ['a knight resting by a campfire at night', 'knight, armor, campfire, night'], ['a small dragon perched on a castle tower', 'dragon, castle, tower'],
    ['a friendly robot watering flowers in a garden', 'robot, watering can, garden, flowers'], ['a steaming bowl of ramen on a wooden counter', 'ramen, food, wooden counter, steam'],
    ['a lighthouse on a cliff at sunset', 'lighthouse, cliff, sunset, ocean'], ['a boy flying a kite on a windy beach', '1boy, kite, beach, wind'],
    ['a bunny in a field of flowers', 'rabbit, flower field'], ['a vintage car on a rainy city street at night', 'car, vintage, city street, rain, night'],
    ['a girl with an umbrella under cherry blossoms', '1girl, umbrella, cherry blossoms'], ['a cottage by a quiet lake in autumn', 'cottage, lake, autumn leaves']],
  // character LoRAs: pose + place pairs that make sense together
  doing: [['standing in a sunny park', 'standing, park, sunlight'], ['sitting on a bench in a park', 'sitting, bench, park'],
    ['waving on a busy city street', 'waving, city street'], ['walking along the beach', 'walking, beach'],
    ['reading a book in a library', 'reading, book, library'], ['smiling in a cozy cafe', 'smiling, cafe, indoors'],
    ['looking back on a snowy street', 'looking back, snow, street'], ['holding a cup of tea in a bedroom', 'holding cup, tea, bedroom, indoors'],
    ['relaxing in a flower field', 'sitting, flower field'], ['standing on a rooftop at night', 'standing, rooftop, night, city lights']],
  objPlaces: [['on a wooden table', 'on table, wooden table'], ['on a shelf', 'shelf'], ['in the grass', 'grass'],
    ['on a windowsill', 'windowsill'], ['in the snow', 'snow'], ['on a picnic blanket', 'picnic blanket']],
  shots: [['full body', 'full body'], ['close-up', 'close-up'], ['upper body', 'upper body']],
  // who wears or shows what an outfit, hairstyle, pose, expression or body part LoRA learns
  people: [['a woman', '1girl'], ['a man', '1boy'], ['an old woman', 'old woman'], ['an old man', 'old man']],
  places: [['in a sunny park', 'park, sunlight'], ['in a cozy cafe', 'cafe, indoors'], ['in a library', 'library'],
    ['on a snowy street', 'snow, street'], ['in a flower field', 'flower field'], ['on a rooftop at night', 'rooftop, night'],
    ['on a beach at sunset', 'beach, sunset'], ['in a quiet forest', 'forest']],
  // place LoRAs: the same place at other times, in other weather, from other sides
  views: [['at sunrise', 'sunrise'], ['on a rainy afternoon', 'rain'], ['at night with warm lights', 'night, warm lights'],
    ['covered in snow', 'snow, winter'], ['on a bright summer day', 'summer, day'], ['with a few people walking through', 'people, walking'],
    ['seen from a high angle', 'from above'], ['in autumn', 'autumn']],
};
/** A person doing one of `list`, with a shot: [sentence, tags]. */
function personScene(list, shot) {
  const [who, whoTag] = pick(RP.people), [s, t] = pick(list), [sh, shTag] = shot || pick(RP.shots);
  return [`${who} ${s}, ${sh}`, `${whoTag}, ${t}, ${shTag}`];
}
// Anatomy: which part, how to say it, what the captions leave out, and test scenes that show it.
const PARTS = {
  hands: { label: 'Hands', noun: 'hands', detail: 'their shape, fingers, nails and joints', shot: ['upper body', 'upper body'],
    focus: 'well-formed hands: the right number of fingers, natural joints and clear detail',
    tests: [['holding a cup of tea', 'holding cup, tea'], ['playing the piano', 'playing piano, piano'], ['waving hello', 'waving'],
      ['writing with a pen at a desk', 'writing, pen, desk'], ['tying a ribbon on a gift box', 'gift box, ribbon']] },
  feet: { label: 'Feet', noun: 'feet', detail: 'their shape, toes and proportions', shot: ['full body', 'full body'],
    focus: 'well-formed feet: natural shape, the right number of toes and clear detail',
    tests: [['walking in sandals on a wooden boardwalk', 'sandals, walking, boardwalk'], ['standing barefoot on a sandy beach', 'barefoot, standing, beach'],
      ['sitting on a dock with feet in the water', 'sitting, dock, water'], ['stepping over a puddle in sneakers', 'sneakers, puddle']] },
  legs: { label: 'Legs', noun: 'legs', detail: 'their shape, length, knees and proportions', shot: ['full body', 'full body'],
    focus: 'well-formed legs: natural length, knees and proportions',
    tests: [['running on a track', 'running, running track'], ['riding a bicycle on a country road', 'riding bicycle, road'],
      ['kicking a football in a park', 'kicking, soccer ball, park'], ['climbing stone stairs', 'climbing stairs, stone stairs'], ['jumping over a stream', 'jumping, stream']] },
  arms: { label: 'Arms', noun: 'arms', detail: 'their shape, elbows, wrists and proportions', shot: ['upper body', 'upper body'],
    focus: 'well-formed arms: natural length, elbows and wrists, and clear detail',
    tests: [['lifting a wooden crate', 'lifting, crate'], ['reaching for a book on a high shelf', 'reaching, bookshelf'], ['climbing a rope', 'climbing, rope'],
      ['stretching after a run', 'stretching, outdoors'], ['carrying a basket of apples', 'carrying, basket, apple']] },
  eyes: { label: 'Eyes', noun: 'eyes', detail: 'their shape, irises, pupils and lashes', shot: ['close-up', 'close-up'],
    focus: 'well-formed eyes: matching shape and size, clear irises and pupils, fine detail',
    tests: [['looking out of a rainy window', 'looking outside, window, rain'], ['reading under a desk lamp', 'reading, desk lamp'],
      ['smiling in the snow', 'smile, snow'], ['looking up at the night sky', 'looking up, night sky']] },
  face: { label: 'Face shape', noun: 'face', detail: 'the face shape, jawline, cheeks, chin and proportions', shot: ['portrait', 'portrait'],
    focus: 'a consistent, well-proportioned face shape: jawline, cheeks, chin and proportions',
    tests: [['in a sunny park', 'park, sunlight'], ['in a cozy cafe', 'cafe, indoors'], ['looking to the side by a window', 'looking to the side, window'],
      ['on a city street at dusk', 'city street, dusk']] },
  mouth: { label: 'Mouth and teeth', noun: 'mouth and teeth', detail: 'the shape of the lips, mouth and teeth', shot: ['close-up', 'close-up'],
    focus: 'a well-formed mouth: natural lips and evenly drawn teeth',
    tests: [['laughing at a picnic', 'laughing, picnic'], ['smiling widely', 'smile, teeth'], ['biting into a red apple', 'eating, apple'],
      ['singing on a small stage', 'singing, stage']] },
  ears: { label: 'Ears', noun: 'ears', detail: 'the shape and detail of the ears', shot: ['close-up', 'close-up'],
    focus: 'well-formed ears: natural shape, size and clear detail',
    tests: [['with hair tucked behind the ear, seen from the side', 'profile, hair behind ear'], ['wearing small earrings, seen from the side', 'earrings, from side'],
      ['listening to music in a park', 'listening to music, park']] },
  extras: { label: 'Tails, wings and horns', noun: 'tails, wings and horns', detail: 'the shape, size and detail of the tails, wings or horns', shot: null,
    focus: 'tails, wings or horns that are well formed, attached naturally and drawn with clear detail',
    // not a person: a fantasy character or creature, so the scene is whole
    scenes: [['a fantasy character with large feathered wings standing on a cliff', 'fantasy, feathered wings, cliff'],
      ['a creature with curled horns in a misty forest', 'horns, forest, fog'], ['a fox spirit with a fluffy tail in a shrine garden', 'fox tail, shrine, garden'],
      ['a dragon knight with wings and horns at sunset', 'dragon, wings, horns, sunset']] },
};
const TEACH = {
  character: { label: 'A character', blurb: 'A person, pet or creature, shown in new scenes', cls: 'need', clsInScene: true,
    clsHint: '(e.g. "cat", "woman", "red mug")', clsHolder: 'e.g. cat',
    clsMsg: 'Say what it is in a word or two (for example "cat", "woman", "red mug"). It helps the model a lot.',
    teach: 'a character',
    tip: 'Character: different <b>angles, outfits, expressions and backgrounds</b>. Mostly the subject, not crowds.',
    focus: 'the subject shown clearly and consistently — face, features and defining details',
    help: m => `Captions start with <b>${esc([m.trigger, m.classword].filter(Boolean).join(', '))}</b> and describe everything that <i>changes</i> between pictures (pose, outfit, background, art style), but not the ${esc(m.classword || 'subject')}'s permanent look, so that gets attached to the trigger word.`,
    cap: (t, c, f) => `You write training captions for an image-generation LoRA that learns one specific ${c}.
Write ONE caption for the image ${f.how}. Start EXACTLY with "${t}, ${c}" and continue naturally from there.
Describe: pose and action, clothing or accessories that could change, expression, camera framing (close-up, full body…), setting/background and lighting.
${CAP_ART}
Do NOT describe the ${c}'s permanent identity (face shape, eye colour, fur or skin pattern, hair colour, body type) — the trigger word must learn those.
${CAP_END}`,
    test: m => { const c = (m.classword || '').trim(), [dg, sh] = [pick(RP.doing), pick(RP.shots)];
      return [`${art(c || 'person')} ${dg[0]}, ${sh[0]}`, `${c ? c + ', ' : ''}${dg[1]}, ${sh[1]}`]; } },
  style: { label: 'A style', blurb: 'Make anything look like these pictures', cls: 'none', suffix: 'style',
    teach: 'an art style',
    tip: 'Style: use many <b>different subjects</b> (people, animals, objects, places) all in the same style.',
    focus: 'a consistent art style — rendering, line work, colour palette, shading and overall look',
    help: m => `Captions describe <b>what's in</b> each picture, not the style, so the style gets attached to your trigger word <b>${esc(m.trigger)}</b>.`,
    cap: (t, c, f) => `You write training captions for an image-generation LoRA that learns an ART STYLE.
Write ONE caption ${f.how}. Start EXACTLY with "${t}," and continue naturally from there.
Describe only the CONTENT: the subject(s) and what they look like, what they are doing, the setting, composition and framing.
Do NOT mention the style, medium, colour palette, line work, shading, or words like "illustration", "drawing", "painting", "anime", "art", "style" — the trigger word must learn the style.
${CAP_END}`,
    test: () => pick(RP.scenes) },
  object: { label: 'An object', blurb: 'A product, item or vehicle', cls: 'need', clsInScene: true,
    clsHint: '(e.g. "red mug", "bicycle", "teddy bear")', clsHolder: 'e.g. red mug',
    clsMsg: 'Say what it is in a word or two (for example "red mug", "bicycle"). It helps the model a lot.',
    teach: 'an object',
    tip: 'Object: different <b>angles, lighting and surroundings</b>. The object should be clearly visible.',
    focus: 'the object shown clearly with accurate shape, materials and details',
    help: m => TEACH.character.help(m),
    cap: (t, c, f) => `You write training captions for an image-generation LoRA that learns one specific ${c}.
Write ONE caption ${f.how}. Start EXACTLY with "${t}, ${c}" and continue naturally from there.
Describe the viewing angle, what surrounds it, background, lighting and framing — NOT the ${c}'s own design details (shape, colours, logos, materials); the trigger word must learn those.
${CAP_ART}
${CAP_END}`,
    test: m => { const c = (m.classword || '').trim(), pl = pick(RP.objPlaces);
      return [`${art(c || 'object')} ${pl[0]}`, `${c || 'object'}, ${pl[1]}, no humans`]; } },
  outfit: { label: 'An outfit', blurb: 'Clothes or a costume, worn by anyone', cls: 'need',
    clsHint: '(e.g. "raincoat", "knight armour", "kimono")', clsHolder: 'e.g. raincoat',
    clsMsg: 'Say what the outfit is in a word or two (for example "raincoat" or "knight armour").',
    teach: 'an outfit', learns: 'the outfit itself',
    tip: 'Outfit: the same outfit on <b>different people, poses and backgrounds</b>. Show the whole outfit clearly in most pictures.',
    focus: 'the outfit shown clearly and consistently — its cut, colours, patterns, materials and details',
    cap: (t, c, f) => `You write training captions for an image-generation LoRA that learns one specific outfit: ${c}.
Write ONE caption ${f.how}. Start EXACTLY with "${t}, ${c}" and continue naturally from there.
Describe who is wearing it (kind of person, hair, expression), their pose and action, camera framing, setting/background and lighting.
${CAP_ART}
Do NOT describe the outfit's own design (cut, colours, patterns, fabric, trims, matching accessories) — the trigger word must learn those.
${CAP_END}`,
    test: () => personScene(RP.doing, pick([RP.shots[0], RP.shots[2]])) },
  hairstyle: { label: 'A hairstyle', blurb: 'A haircut or styling, on anyone', cls: 'need',
    clsHint: '(e.g. "braided bun", "curly bob")', clsHolder: 'e.g. braided bun',
    clsMsg: 'Say what the hairstyle is in a word or two (for example "braided bun" or "curly bob").',
    teach: 'a hairstyle', learns: 'the hairstyle',
    tip: 'Hairstyle: the same hairstyle seen from the <b>front, side and back</b>, on different people if you can. Keep the hair clearly visible, not under a hat.',
    focus: 'the hairstyle shown clearly — its shape, length, texture and how it is styled',
    cap: (t, c, f) => `You write training captions for an image-generation LoRA that learns one specific hairstyle: ${c}.
Write ONE caption ${f.how}. Start EXACTLY with "${t}, ${c}" and continue naturally from there.
Describe the person (kind of person, expression, clothing), their pose, camera framing, setting/background and lighting. You may name the hair colour.
${CAP_ART}
Do NOT describe the hairstyle itself (shape, length, texture, parting, how it is tied or styled, hair accessories) — the trigger word must learn those.
${CAP_END}`,
    test: () => personScene(RP.doing, pick([RP.shots[2], ['seen from behind', 'from behind'], ['portrait', 'portrait']])) },
  pose: { label: 'A pose', blurb: 'A body position or action', cls: 'optional',
    clsHint: '(optional, e.g. "sitting cross-legged")', clsHolder: 'e.g. jumping pose',
    teach: 'a pose', learns: 'the pose',
    tip: 'Pose: the same pose with <b>different people, outfits, angles and places</b>. The whole body should be visible.',
    focus: 'the pose shown clearly and accurately — body position, arms, legs and balance',
    cap: (t, c, f) => `You write training captions for an image-generation LoRA that learns one specific pose${c ? ': ' + c : ''}.
Write ONE caption ${f.how}. Start EXACTLY with "${c ? `${t}, ${c}` : t + ','}" and continue naturally from there.
Describe who is in the picture (kind of person, clothing, hair, expression), the camera framing, setting/background and lighting.
${CAP_ART}
Do NOT describe the pose (body position, where the arms, legs, hands and head are, the action or gesture) — the trigger word must learn it.
${CAP_END}`,
    test: () => personScene(RP.places, ['full body', 'full body']) },
  expression: { label: 'An expression', blurb: 'A look on the face, like a shy smile', cls: 'optional',
    clsHint: '(optional, e.g. "shy smile", "surprised")', clsHolder: 'e.g. shy smile',
    teach: 'a facial expression', learns: 'the expression',
    tip: 'Expression: the same expression on <b>different faces</b>. Mostly close-ups where the face is clear.',
    focus: 'the facial expression shown clearly — eyes, eyebrows, mouth and the feeling it shows',
    cap: (t, c, f) => `You write training captions for an image-generation LoRA that learns one specific facial expression${c ? ': ' + c : ''}.
Write ONE caption ${f.how}. Start EXACTLY with "${c ? `${t}, ${c}` : t + ','}" and continue naturally from there.
Describe who is in the picture (kind of person, hair, clothing), their pose, the camera framing, setting/background and lighting.
${CAP_ART}
Do NOT describe the facial expression, mood or feeling (eyes, eyebrows, mouth, tears, blush) — the trigger word must learn it.
${CAP_END}`,
    test: () => personScene(RP.places, pick([['close-up', 'close-up'], ['portrait', 'portrait']])) },
  anatomy: { label: 'Anatomy', blurb: 'Better hands, eyes, ears, wings and more', cls: 'part',
    teach: 'well-drawn body parts', learns: 'how that part looks',
    tip: 'Anatomy: clear, well-drawn examples of this part in <b>many positions and angles</b>, on different people or characters. The part should be easy to see.',
    cap: (t, c, f, part) => `You write training captions for an image-generation LoRA that learns to draw ${part.noun} well.
Write ONE caption ${f.how}. Start EXACTLY with "${t}, ${c}" and continue naturally from there.
Describe the whole picture: who or what is shown, pose and action, clothing, camera framing, setting/background and lighting. You may say where the ${part.noun} are and what they are doing.
${CAP_ART}
Do NOT describe how the ${part.noun} look (${part.detail}) — the trigger word must learn that.
${CAP_END}`,
    test: m => { const part = PARTS[m.part] || PARTS.hands;
      return part.scenes ? pick(part.scenes) : personScene(part.tests, part.shot); } },
  place: { label: 'A place', blurb: 'A room, building or landscape', cls: 'optional',
    clsHint: '(optional, e.g. "old library", "harbour town")', clsHolder: 'e.g. old library',
    teach: 'a place', learns: "the place's own features",
    tip: 'Place: the same place from <b>different viewpoints, times of day and weather</b>. Few people blocking the view.',
    focus: 'the place shown clearly — its layout, architecture, landmarks and atmosphere',
    cap: (t, c, f) => `You write training captions for an image-generation LoRA that learns one specific place${c ? ': ' + c : ''}.
Write ONE caption ${f.how}. Start EXACTLY with "${c ? `${t}, ${c}` : t + ','}" and continue naturally from there.
Describe what changes between pictures: people, animals or things that come and go, the weather, time of day and lighting, and the viewpoint and framing.
${CAP_ART}
Do NOT describe the place's own lasting features (layout, architecture, furniture, landmarks, colours and materials) — the trigger word must learn those.
${CAP_END}`,
    test: () => { const [s, t] = pick(RP.views); return [`a wide view ${s}`, `scenery, ${t}`]; } },
  camera: { label: 'A camera look', blurb: 'An angle, lens or way of framing', cls: 'optional',
    clsHint: '(optional, e.g. "fisheye lens", "low angle")', clsHolder: 'e.g. low angle',
    teach: 'a camera angle or lens look', learns: 'the camera angle or lens',
    tip: 'Camera: the same angle, lens or framing across <b>many different subjects and scenes</b>.',
    focus: 'the camera look shown consistently — viewpoint, distance, perspective, lens and framing',
    cap: (t, c, f) => `You write training captions for an image-generation LoRA that learns one specific camera look${c ? ': ' + c : ''}.
Write ONE caption ${f.how}. Start EXACTLY with "${c ? `${t}, ${c}` : t + ','}" and continue naturally from there.
Describe only the CONTENT: the subject(s) and what they look like and do, the setting, lighting and colours.
${CAP_ART}
Do NOT mention the camera angle, viewpoint, distance, lens, perspective, framing or depth of field (no "close-up", "from above", "wide shot", "fisheye" and the like) — the trigger word must learn those.
${CAP_END}`,
    test: () => pick(RP.scenes) },
  lighting: { label: 'A lighting look', blurb: 'A kind of light and shadow', cls: 'optional',
    clsHint: '(optional, e.g. "golden hour", "neon glow")', clsHolder: 'e.g. golden hour',
    teach: 'a lighting look', learns: 'the lighting',
    tip: 'Lighting: the same kind of light across <b>many different subjects and places</b>.',
    focus: 'the lighting shown consistently — light direction, colour, shadows and contrast',
    cap: (t, c, f) => `You write training captions for an image-generation LoRA that learns one specific lighting look${c ? ': ' + c : ''}.
Write ONE caption ${f.how}. Start EXACTLY with "${c ? `${t}, ${c}` : t + ','}" and continue naturally from there.
Describe only the CONTENT: the subject(s) and what they look like and do, the setting, composition and framing.
${CAP_ART}
Do NOT mention the light (light sources, direction, colour of the light, shadows, glow, contrast, time of day or the mood the light makes) — the trigger word must learn those.
${CAP_END}`,
    test: () => pick(RP.scenes) },
};
const kindOf = m => TEACH[m?.kind] || TEACH.character;   // a project from a newer Lumi with an unknown kind still opens
const partOf = m => kindOf(m).cls === 'part' ? PARTS[m.part] || null : null;
/** The words every caption and test prompt starts with: the trigger word, then the class word if the card uses one. */
function capPrefix(m) {
  const c = kindOf(m).cls === 'none' ? '' : (partOf(m)?.noun || (m.classword || '').trim());
  return c ? `${m.trigger}, ${c}` : m.trigger;
}
/** What the LoRA learns, for the vision model's instructions, e.g. "a character: cat" or "well-drawn hands". */
function teachLine(m) {
  const K = kindOf(m), part = partOf(m);
  if (K.cls === 'part') return part ? `well-drawn ${part.noun}` : K.teach;
  return K.teach + (K.cls !== 'none' && m.classword ? ': ' + m.classword : '');
}
const focusOf = m => partOf(m)?.focus || kindOf(m).focus || '';

// ==== Sidebar
async function refreshSide() {
  try { info = await api('/api/train/info'); } catch { return; }
  let ds = [];
  try { ds = (await api('/api/train/datasets')).datasets; } catch {}
  const running = info.job && ['starting', 'running', 'stopping'].includes(info.job.status) ? info.job : null;
  $('#trProjects').innerHTML = ds.map(d => `<div class="tr-item ${proj?.name === d.name ? 'active' : ''}" data-p="${esc(d.name)}">
      <span class="n">${esc(d.name)}</span>
      <small title="${running?.dataset === d.name ? 'Training now' : d.images + ' training images'}">${running?.dataset === d.name ? 'Training' : d.images + ' img'}</small>
      <span class="item-acts"><button data-p-ren="${esc(d.name)}" title="Rename project" aria-label="Rename project ${esc(d.name)}" data-asset="A017">Rename</button><button data-p-del="${esc(d.name)}" title="Delete project" aria-label="Delete project ${esc(d.name)}" data-asset="A018">Delete</button></span></div>`).join('') || '<div class="small muted">None yet.</div>';
  try {   // replace (not merge), so renamed/deleted LoRAs disappear
    const fresh = (await api('/api/train/loras')).loras || {};
    for (const k of Object.keys(studioLoras)) if (!(k in fresh)) delete studioLoras[k];
    Object.assign(studioLoras, fresh);
  } catch {}
  const ls = Object.values(studioLoras).sort((a, b) => b.created - a.created);
  $('#trLoras').innerHTML = ls.map(l => `<div class="tr-item" data-l="${esc(l.file)}" title="Click to use it in the Images tab">
      <span class="n">${esc(l.file.replace(/\.safetensors$/, ''))}<br><small>${esc(l.trigger || '')} · ${MODEL_TYPES[l.family]?.short || 'SDXL'}</small></span>
      <span class="item-acts"><button data-l-ren="${esc(l.file)}" title="Rename LoRA" aria-label="Rename LoRA" data-asset="A017">Rename</button><button data-l-del="${esc(l.file)}" title="Delete LoRA" aria-label="Delete LoRA" data-asset="A018">Delete</button></span></div>`).join('')
    || '<div class="small muted">Trained LoRAs appear here.</div>';
  const e = info.engines || {};
  $('#trEngines').innerHTML = `SDXL trainer: ${e.onetrainer?.ready ? 'ready' : 'not installed'}<br>Qwen Image trainer: ${e.aitoolkit?.ready ? 'ready' : 'not installed'}`;
  $$('#trFamily .eng').forEach(el => {
    const st = info.families?.[el.closest('button').dataset.f] || { ready: e[el.dataset.eng]?.ready, why: 'Trainer not installed' };
    const ok = st.ready;
    el.textContent = ok ? 'Ready' : st.why;
    el.style.color = ok ? 'var(--c-done)' : 'var(--c-wait)';
    el.closest('button').disabled = !ok;
  });
  if (running && !poll) startPolling();
}
$('#trProjects').onclick = async e => {
  const ren = e.target.closest('[data-p-ren]'), del = e.target.closest('[data-p-del]');
  if (ren) {
    const old = ren.dataset.pRen;
    const name = await askText('Rename project', old, { ok: 'Rename', message: 'Letters, numbers, - and _ only (no spaces).',
      validate: v => !/^[A-Za-z0-9_-]{1,48}$/.test(v) ? 'Use only letters, numbers, - and _ (no spaces, up to 48).' : '' });
    if (!name || name === old) return;
    try { await post('dataset_rename', { name: old, new: name }); } catch (err) { return toastError("Couldn't rename the project", err); }
    if (proj?.name === old) { proj.name = name; $('#trName').value = name; }
    refreshSide(); return;
  }
  if (del) {
    const name = del.dataset.pDel;
    let runs = [];
    try { runs = (await post('runs', { dataset: name })).runs; } catch {}
    const runSize = runs.reduce((t, r) => t + r.size + r.staged_size, 0);
    if (!await askConfirm('Its images and captions go to the Recycle Bin. LoRAs you kept from it stay in your loras folder.',
      { title: `Delete the project "${name}"?`, ok: 'Delete project', danger: true })) return;
    const withRuns = runs.length > 0 && await askConfirm(`They take up ${fmtSize(runSize)} and are erased, not sent to the Recycle Bin. If you keep them, you can still find them on disk later.`,
      { title: `Also delete its ${runs.length} training run${runs.length > 1 ? 's' : ''}?`, ok: 'Delete runs too', cancel: 'Keep the runs', danger: true });
    try {
      const { freed } = await post('dataset_delete', { name, with_runs: withRuns });
      if (proj?.name === name) { proj = null; $('#trWizard').hidden = true; $('#trEmpty').hidden = false; }
      refreshSide();
      toast(`Moved "${name}" to the Recycle Bin${freed ? ` and freed ${fmtSize(freed)} of runs` : ''}.`, { kind: 'ok' });
    } catch (err) { toastError("Couldn't delete the project", err); }
    return;
  }
  const it = e.target.closest('[data-p]'); if (it) openProject(it.dataset.p);
};
$('#trLoras').onclick = async e => {
  const ren = e.target.closest('[data-l-ren]'), del = e.target.closest('[data-l-del]');
  if (ren || del) {
    const file = (ren || del).dataset.lRen || (ren || del).dataset.lDel;
    const matchesFile = n => n.split(/[\/]/).pop() === file;
    if (ren) {
      const name = await askText('Rename LoRA file', file.replace(/\.safetensors$/, ''), { ok: 'Rename',
        validate: v => !/^[A-Za-z0-9_.-]{1,68}$/.test(v) ? 'Use only letters, numbers, dots, - and _ (no spaces).' : '' });
      if (!name || name + '.safetensors' === file) return;
      try {
        const entry = await post('lora_rename', { file, new: name });
        imgLoras.forEach(l => { if (matchesFile(l.name)) l.name = entry.file; });   // keep it selected in the Images tab
        LS.set('imgLoras', imgLoras);
      } catch (err) { return toastError("Couldn't rename the LoRA", err); }
    } else {
      if (!await askConfirm('The file moves from your loras folder to the Recycle Bin. Its training project and runs are not affected.',
        { title: `Delete the LoRA "${file}"?`, ok: 'Delete LoRA', danger: true })) return;
      try {
        await post('lora_delete', { file });
        const keep = imgLoras.filter(l => !matchesFile(l.name)); imgLoras.length = 0; imgLoras.push(...keep);
        LS.set('imgLoras', imgLoras);
      } catch (err) { return toastError("Couldn't delete the LoRA", err); }
    }
    await refreshSide(); loadLoraList(); return;
  }
  const it = e.target.closest('[data-l]'); if (!it) return;
  const comfyName = (window.allLorasList?.() || []).find(n => n.split(/[\\/]/).pop() === it.dataset.l) || it.dataset.l;
  if (!imgLoras.some(l => l.name === comfyName)) imgLoras.push({ name: comfyName, strength: 0.8 });
  LS.set('imgLoras', imgLoras);
  const fam = studioLoras[it.dataset.l]?.family;
  showView('image');
  const wf = recipeForFamily(fam);
  if (fam && imgMode === 'edit' && !RECIPES[wf]?.edit) setImgMode('create');   // only some recipes can edit
  if (wf && $('#wfSelect').value !== wf) { $('#wfSelect').value = wf; $('#wfSelect').onchange(); }
  loadLoraList();
};

// ==== Projects
function newProject() {
  proj = { name: '', meta: { kind: '', family: '', strength: 'balanced' }, images: [], isNew: true };
  $('#rvFocus').value = ''; $('#rvMin').value = ''; $('#rvMax').value = ''; $('#rvStatus').textContent = '';
  $('#trName').value = ''; $('#trTrigger').value = ''; $('#trClass').value = '';
  showWizard(); goStep(1);
}
$('#trNew').onclick = newProject;
$('#trStart').onclick = newProject;

async function openProject(name) {
  const d = await api('/api/train/dataset/' + encodeURIComponent(name));
  proj = { name, meta: d.meta || {}, images: d.images, rejected: d.rejected || [] };
  $('#rvFocus').value = ''; $('#rvMin').value = ''; $('#rvMax').value = ''; $('#rvStatus').textContent = '';   // per-project review settings
  $('#trName').value = name; $('#trTrigger').value = proj.meta.trigger || ''; $('#trClass').value = proj.meta.classword || '';
  showWizard();
  // jump to where the user left off
  const job = (await api('/api/train/jobs')).jobs.find(j => j.dataset === name);
  proj.job = job || null;
  const s = job ? 5 : !proj.images.length ? 2 : proj.images.some(i => !hasCaption(i)) ? 3 : 4;
  goStep(proj.meta.kind ? s : 1);
  refreshSide();
}
function showWizard() { $('#trEmpty').hidden = true; $('#trWizard').hidden = false; $('#trCancel').hidden = !proj?.isNew; }
$('#trCancel').onclick = () => { proj = null; $('#trWizard').hidden = true; $('#trEmpty').hidden = false; $('#trStart').focus(); };

async function saveMeta(extra = {}) {
  Object.assign(proj.meta, extra);
  if (proj.name) await post('dataset_meta', { name: proj.name, meta: proj.meta });
}

// ==== Stepper
function goStep(n) {
  step = n;
  $$('.tr-step').forEach(s => s.hidden = +s.dataset.step !== n);
  $$('#trSteps button').forEach(b => {
    const k = +b.dataset.s, locked = k > 1 && (!proj || proj.isNew || !proj.name);
    b.classList.toggle('active', k === n); b.classList.toggle('done', k < n);
    if (k === n) b.setAttribute('aria-current', 'step'); else b.removeAttribute('aria-current');
    b.setAttribute('aria-disabled', locked ? 'true' : 'false');
    b.title = locked ? 'Finish step 1 first' : '';
  });
  ({ 1: renderStep1, 2: renderStep2, 3: renderStep3, 4: renderStep4, 5: renderStep5 })[n]();
  $('.tr-main').scrollTop = 0;
}
$('#trSteps').onclick = async e => {
  const b = e.target.closest('[data-s]'); if (!b || !proj) return;
  const n = +b.dataset.s;
  if (n > 1 && (proj.isNew || !proj.name)) return fieldError($('#trName'), 'Complete this step first: enter a project name and a trigger word.');
  for (let k = step; k < n; k++) {
    if (k !== step) goStep(k);                 // show the step that needs attention
    if (!(await validate(k))) return;
  }
  goStep(n);
};
$('#trWizard').addEventListener('click', async e => {
  if (e.target.closest('[data-next]')) { if (await validate(step)) goStep(step + 1); }
  if (e.target.closest('[data-prev]')) goStep(step - 1);
});

// Show a problem right under the field it belongs to (and move focus there), instead of a pop-up.
function fieldError(el, msg) {
  if (!el) return toast(msg, { kind: 'warn' }), false;
  const holder = el.closest('div') || el.parentElement;
  let box = holder.querySelector(':scope > .field-err');
  if (!box) { box = document.createElement('div'); box.className = 'field-err'; box.id = 'fe' + Math.random().toString(36).slice(2, 8); box.setAttribute('role', 'alert'); holder.appendChild(box); }
  box.textContent = msg;
  el.setAttribute('aria-invalid', 'true'); el.setAttribute('aria-describedby', box.id);
  const clear = () => { box.remove(); el.removeAttribute('aria-invalid'); el.removeAttribute('aria-describedby'); };
  el.addEventListener(el.matches('input, select, textarea') ? 'input' : 'click', clear, { once: true });
  el.scrollIntoView({ block: 'center', behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
  (el.matches('input, select, textarea, button') ? el : el.querySelector('button, input'))?.focus({ preventScroll: true });
  return false;
}
async function validate(s) {
  if (s === 1) {
    const m = proj.meta, name = $('#trName').value.trim(), trig = $('#trTrigger').value.trim(), cls = $('#trClass').value.trim();
    if (!TEACH[m.kind]) return fieldError($('#trKind'), 'Choose what to train.');
    const K = kindOf(m);
    if (!/^[A-Za-z0-9_-]{1,48}$/.test(name)) return fieldError($('#trName'), 'Give the project a name using letters, numbers, - or _ (no spaces).');
    if (!trig || /\s/.test(trig)) return fieldError($('#trTrigger'), `Enter a trigger word: one made-up word without spaces, for example "${suggestTrigger()}".`);
    if (K.cls === 'part' && !PARTS[m.part]) return fieldError($('#trPart'), 'Choose which part the LoRA should learn.');
    if (K.cls === 'need' && !cls) return fieldError($('#trClass'), K.clsMsg);
    if (!m.family) return fieldError($('#trFamily'), 'Choose the image model to train for.');
    if (ckptFam(m.family) && !$('#trModel').value) return fieldError($('#trModel'), 'Choose a base checkpoint.');
    if (unetFam(m.family) && !$('#trModel').value) return fieldError($('#trModel'), 'Choose the image model file to train on.');
    if (fileFam(m.family)) {   // a file the trainer can't read is caught here, not after the download
      const why = await fileProblem(m.family, $('#trModel').value);
      if (why) return fieldError($('#trModel'), why);
    }
    if (proj.isNew) {
      let exists = false;
      try { exists = (await api('/api/train/datasets')).datasets.some(d => d.name === name); }
      catch (e) { return toastError("Couldn't check the project name", e), false; }
      if (exists) return fieldError($('#trName'), 'A project with that name already exists. Choose another name.');
    } else if (name !== proj.name) { $('#trName').value = proj.name; return fieldError($('#trName'), 'To rename a project, use Rename next to it in the list on the left.'); }
    // Anatomy: the part's name is the class word; cards without a class word save none
    const extra = { trigger: trig, classword: K.cls === 'part' ? PARTS[m.part].noun : K.cls === 'none' ? '' : cls };
    if (K.cls !== 'part' && m.part) m.part = '';   // dataset.json keeps keys it isn't sent, so clear it
    if (fileFam(m.family)) extra.model = $('#trModel').value;
    else Object.assign(extra, { model: $('#qUnet').value, clip: $('#qClip').value, vae: $('#qVae').value });
    const before = { ...m }, wasNew = proj.isNew;
    proj.name = name;
    try { await saveMeta(extra); }
    catch (e) {   // not saved: keep the words that were there before
      proj.meta = before; if (wasNew) proj.name = null;
      const field = /trigger word/i.test(e.message) ? $('#trTrigger') : /use this word/i.test(e.message) ? $('#trClass')
        : /use that name/i.test(e.message) ? $('#trName') : null;
      return field ? fieldError(field, e.message) : (toastError("Couldn't save the project", e), false);
    }
    proj.isNew = false; $('#trCancel').hidden = true;   // saved now: leave it from the project list
    refreshSide();
    return true;
  }
  if (s === 2) {
    if (proj.images.length < 3) return fieldError($('#trDrop'), `Add at least 3 images (15–40 is best). You have ${proj.images.length}.`);
    if (proj.images.length < 10 && !await askConfirm('Results are usually better with 15–40 images.',
      { title: `Continue with only ${proj.images.length} images?`, ok: 'Continue anyway', cancel: 'Add more' })) return false;
    return true;
  }
  if (s === 3) {
    const missing = proj.images.filter(i => !hasCaption(i)).length;
    if (missing && !await askConfirm("Images without captions usually give worse results. Use Write missing captions to fill them in.",
      { title: `${missing} image${missing > 1 ? 's have' : ' has'} no caption`, ok: 'Continue anyway', cancel: 'Go back' })) return false;
    return true;
  }
  if (s === 4) { await saveMeta({ overrides: readOverrides() }); return true; }
  return true;
}

// ==== Step 1
function suggestTrigger() {
  const base = ($('#trName').value || $('#trClass').value || 'my').toLowerCase().replace(/[^a-z]/g, '').slice(0, 5) || 'my';
  return base + ['zx', 'qv', 'kx', 'vy'][Math.floor(Math.random() * 4)] + (proj ? kindOf(proj.meta).suffix || '' : '');
}
$('#trSuggest').onclick = () => { $('#trTrigger').value = suggestTrigger(); };
// The cards, drawn once from TEACH; Anatomy's parts fill the "Which part?" list.
$('#trKind').innerHTML = Object.entries(TEACH).map(([k, K]) =>
  `<button type="button" data-k="${k}" aria-pressed="false"><b>${esc(K.label)}</b><small>${esc(K.blurb)}</small></button>`).join('');
$('#trFamily').innerHTML = Object.entries(TRAIN_TYPES).map(([f, T]) =>
  `<button type="button" data-f="${f}"><b>${esc(MODEL_TYPES[f].label)}</b><small>${esc(T.blurb)}</small><i class="eng" data-eng="${T.eng}"></i></button>`).join('');
$('#trPart').innerHTML = '<option value="">Choose a part</option>' + Object.entries(PARTS).map(([k, p]) => `<option value="${k}">${esc(p.label)}</option>`).join('');
$('#trKind').onclick = e => { const b = e.target.closest('[data-k]'); if (b) { proj.meta.kind = b.dataset.k; focusFollows(); renderStep1(); } };
$('#trPart').onchange = e => { proj.meta.part = e.target.value; focusFollows(); };
// The AI review's focus box follows the card, unless you wrote your own.
function focusFollows() { if (!proj.meta.focus) $('#rvFocus').value = ''; }
$('#trFamily').onclick = e => { const b = e.target.closest('[data-f]'); if (!b || b.disabled) return;
  const was = proj.meta.family, now = b.dataset.f;
  if (was !== now) {   // the model file and the advanced settings belong to one model type
    const kept = proj.modelFor ||= {};
    if (fileFam(was) && $('#trModel').value) kept[was] = $('#trModel').value;
    proj.meta.model = kept[now] || ''; proj.meta.overrides = {}; plan = null;
  }
  proj.meta.family = now; renderStep1(); };
// Base checkpoints come from ComfyUI: refill the list whenever ComfyUI's lists reload, keeping the one picked.
window.comfyListsChanged = () => {
  if (!proj || $('#trModelBox').hidden) return;
  const cur = $('#trModel').value;
  renderStep1();
  if (cur && [...$('#trModel').options].some(o => o.value === cur)) $('#trModel').value = cur;
};
// Why the trainer can't use a model file for this type ('' when it can, or when Lumi can't tell).
async function fileProblem(fam, file) {
  if (!file) return '';
  const folder = unetFam(fam) ? 'diffusion_models' : 'checkpoints';
  try { return (await api(`/api/train/model_info?folder=${folder}&family=${encodeURIComponent(fam)}&name=${encodeURIComponent(file)}`)).problem || ''; }
  catch { return ''; }
}
async function updateModelHint() {
  const fam = proj?.meta.family, file = $('#trModel').value, el = $('#trModelHint');
  el.hidden = true; el.textContent = '';
  if (!fileFam(fam) || !file) return;
  const why = await fileProblem(fam, file);
  if (proj?.meta.family !== fam || $('#trModel').value !== file) return;
  el.hidden = !why; el.textContent = why;
}
$('#trModel').addEventListener('change', updateModelHint);
function renderStep1() {
  const m = proj.meta;
  const K = TEACH[m.kind];
  $$('#trKind button').forEach(b => { const on = b.dataset.k === m.kind; b.classList.toggle('sel', on); b.setAttribute('aria-pressed', String(on)); });
  $$('#trFamily button').forEach(b => b.classList.toggle('sel', b.dataset.f === m.family));
  $('#trClassBox').hidden = !K || K.cls === 'none' || K.cls === 'part';
  if (K?.clsHint) { $('#trClassHint').textContent = K.clsHint; $('#trClass').placeholder = K.clsHolder; }
  $('#trPartBox').hidden = K?.cls !== 'part';
  $('#trPart').value = PARTS[m.part] ? m.part : '';
  $('#trName').disabled = !proj.isNew;
  $('#trModelBox').hidden = !fileFam(m.family);
  const unet = unetFam(m.family), ck = (unet ? comfy.unets : comfy.ckpts) || [];
  $('#trModelLabel').innerHTML = unet ? 'Image model <span class="muted">(diffusion model)</span>' : 'Base checkpoint';
  $('#trModel').innerHTML = ck.map(c => `<option>${esc(c)}</option>`).join('')
    || `<option value="">(no ${unet ? 'image model files' : 'checkpoints'} found. Is ComfyUI running?)</option>`;
  const guess = TRAIN_TYPES[m.family]?.guess || /illustrious/i;
  const want = m.model && ck.includes(m.model) ? m.model : ck.find(c => guess.test(c)) || ck[0];
  if (want) $('#trModel').value = want;
  updateModelHint();
}

// ==== AI notes
// The small labels on thumbnails only fit a line, so the full AI note appears in a hover box (never cut off
// by the thumbnail) and in the picture viewer's side panel.
const VERDICT = { keep: 'Keep', maybe: 'Maybe', reject: 'Reject' };
const bestNote = f => `Best of ${similar.count[f]} similar images.`;
function similarNote(f) {
  const r = proj?.meta.review?.[f];
  return [`Looks nearly the same as ${similar.of[f]}, the best of this group.`,
    r ? `Score ${r.score.toFixed(1)}/10` : '', r?.reason || ''].filter(Boolean).join('\n');
}
function reviewNote(r) {
  return [`${VERDICT[r.verdict] || ''} · score ${r.score.toFixed(1)}/10 · rank #${r.rank}`,
    r.over ? 'Ranked past your maximum, so it would be set aside to stay in range.' : '',
    r.reason, r.issues?.length ? 'Issues: ' + r.issues.join(', ') : '',
    `Focus ${r.focus}/10${r.match != null ? ` · match ${r.match}/10` : ''} · quality ${r.quality}/10`].filter(Boolean).join('\n');
}
function reviewPanel(file) {
  const r = proj?.meta.review?.[file];
  if ((proj?.meta.refs || []).includes(file)) return "<div class=\"lb-ai\"><h4 data-asset=\"A033\">AI review</h4><div class=\"muted\">Starred reference image: the others are compared against it, so it isn't scored.</div></div>";
  const lead = similar.of[file], alike = lead ? `<div class="muted">Looks nearly the same as ${esc(lead)}, the best of this group.</div>`
    : similar.count[file] ? `<div class="muted">${bestNote(file)}</div>` : '';
  if (!r) return alike && `<div class="lb-ai"><h4>Similar images</h4>${alike}</div>`;
  const row = (k, v) => `<div><div class="k">${k}</div><div class="v">${v}</div></div>`;
  return `<div class="lb-ai"><h4 data-asset="A033">AI review</h4>
    <div class="row2">${row('Verdict', lead ? '<span class="vd-word maybe">Similar</span>' : `<span class="vd-word ${r.verdict}">${VERDICT[r.verdict]}</span>`)}${r.rank ? row('Rank', `#${r.rank}`) : ''}
      ${row('Score', `${r.score.toFixed(1)} / 10`)}${row('Focus', `${r.focus} / 10`)}
      ${r.match != null ? row('Match to starred', `${r.match} / 10`) : ''}${row('Quality', `${r.quality} / 10`)}</div>
    ${alike}${r.over ? '<div class="muted">Ranked past your maximum, so it would be set aside to stay in range.</div>' : ''}
    <div class="k">Comment</div><div class="txt">${esc(r.reason)}</div>
    ${r.issues?.length ? `<div class="k">Issues</div><div class="txt">${esc(r.issues.join(', '))}</div>` : ''}</div>`;
}
const judged = {};   // comparison label -> AI pick result, for the viewer
function judgeNote(r) {
  return `AI pick ${r.score.toFixed(1)} · style ${r.style} · prompt ${r.prompt} · copying ${r.copying} · quality ${r.quality}\n${r.reason}`;
}
function judgePanel(label) {
  const r = judged[label]; if (!r) return '';
  const row = (k, v) => `<div><div class="k">${k}</div><div class="v">${v}</div></div>`;
  return `<div class="lb-ai"><h4 data-asset="A033">AI pick: ${esc(label)}</h4>
    <div class="row2">${row('Score', `${r.score.toFixed(1)} / 10`)}${row('Style', `${r.style} / 10`)}
      ${row('Prompt', `${r.prompt} / 10`)}${row('Copying', `${r.copying} / 10`)}${row('Quality', `${r.quality} / 10`)}${r.best ? row('', '<span data-asset="A029">Best</span>') : ''}</div>
    <div class="k">Comment</div><div class="txt">${esc(r.reason)}</div></div>`;
}
// One floating note for every [data-note] element in the LoRA tab.
const hoverNote = document.createElement('div'); hoverNote.className = 'hover-note'; hoverNote.hidden = true; document.body.append(hoverNote);
document.addEventListener('mouseover', e => {
  const el = e.target.closest?.('[data-note]');
  if (!el) { hoverNote.hidden = true; return; }
  hoverNote.textContent = el.dataset.note; hoverNote.hidden = false;
  const r = el.getBoundingClientRect(), h = hoverNote.offsetHeight, w = hoverNote.offsetWidth;
  const top = r.bottom + 6 + h < innerHeight ? r.bottom + 6 : Math.max(6, r.top - 6 - h);
  hoverNote.style.top = top + 'px'; hoverNote.style.left = Math.max(6, Math.min(innerWidth - w - 6, r.left)) + 'px';
});
document.addEventListener('scroll', () => { hoverNote.hidden = true; }, true);
// ---- Similar images. similar.js compares the pictures themselves. Its results are kept while Lumi is open, so only new pictures are read.
const prints = new Map(), alikes = new Map();   // picture -> fingerprint, pair -> alike or not
const printKey = i => `${proj.name}/${i.file}/${i.size}`;
const pairKey = (a, b) => a < b ? a + '|' + b : b + '|' + a;
let matching = null, similar = { of: {}, count: {} };   // of: image -> the best one it looks like; count: best one -> how many look like it, itself included
/** Compare every pair that hasn't been compared yet, in short turns so the page stays responsive. */
async function compareImages() {
  if (matching) return matching;
  const p = proj, still = () => proj === p;
  const work = async () => {
    for (let changed = true; changed && still();) {   // again if pictures were added meanwhile
      changed = false;
      const todo = p.images.filter(i => !prints.has(printKey(i)));
      await Promise.all([0, 1, 2, 3].map(async () => {
        for (let i; still() && (i = todo.shift());) {
          const k = printKey(i); changed = true;
          let f = null; try { f = await similarPics.read(thumbUrl(i.file)); } catch { /* the browser can't open it: it stays out of the comparison */ }
          prints.set(k, f);
        }
      }));
      let t = performance.now();
      const list = still() ? p.images.map(printKey).filter(k => prints.get(k)) : [];
      for (let a = 0; a < list.length; a++) for (let b = a + 1; b < list.length; b++) {
        const k = pairKey(list[a], list[b]); if (alikes.has(k)) continue;
        alikes.set(k, similarPics.compare(prints.get(list[a]), prints.get(list[b])).same); changed = true;
        if (performance.now() - t > 25) { await new Promise(r => setTimeout(r)); t = performance.now(); if (!still()) return; }
      }
    }
  };
  matching = work();
  try { await matching; } finally { matching = null; }
}
const compared = () => proj.images.every(i => prints.has(printKey(i))) && !matching;
/** Group similar images around the best one: a starred reference, then the AI's choice, then the AI review score, then size.
 *  References and images the user kept are never marked as similar. */
function groupSimilar() {
  const m = proj.meta, rv = m.review || {}, refs = m.refs || [], best = m.simBest || [], kept = m.simKeep || [];
  const px = i => i.w ? i.w * i.h : (dims[i.file] || [0, 0])[0] * (dims[i.file] || [0, 0])[1];
  const by = i => [refs.includes(i.file) ? 1 : 0, best.includes(i.file) ? 1 : 0, rv[i.file]?.score || 0, px(i), i.size || 0];
  const order = proj.images.map(i => ({ i, k: by(i) })).sort((a, b) => { const n = a.k.findIndex((v, x) => v !== b.k[x]); return n < 0 ? 0 : b.k[n] - a.k[n]; }).map(x => x.i);
  similar = { of: {}, count: {} };
  for (const [lead, ...rest] of similarPics.groups(order, (a, b) => !!alikes.get(pairKey(printKey(a), printKey(b))))) {
    const extra = rest.filter(i => !refs.includes(i.file) && !kept.includes(i.file));
    for (const i of extra) similar.of[i.file] = lead.file;
    if (extra.length) similar.count[lead.file] = extra.length + 1;
  }
}
async function setAside(files) {
  await post('reject_images', { name: proj.name, files });
  proj.images = proj.images.filter(i => !files.includes(i.file));
  proj.rejected = [...new Set([...(proj.rejected || []), ...files])];
  renderStep2(); refreshSide();
}
async function setAsideSimilar() {
  const files = Object.keys(similar.of), n = files.length; if (!n) return;
  if (!await askConfirm(`The best one of each group stays, so ${proj.images.length - n} will remain. You can restore the others until you close Lumi. After that, they go to the Recycle Bin.`,
    { title: `Set aside ${n} similar image${n === 1 ? '' : 's'}?`, ok: 'Set aside' })) return;
  try { await setAside(files); $('#trReview').open = true; } catch (e) { toastError("Couldn't set the images aside", e); }
}

// ==== Step 2
function renderStep2() {
  $('#trGalleryPick').hidden = true;
  const n = proj.images.length;
  // The server reads each picture's real size from the file; that always wins over a measured preview.
  for (const i of proj.images) if (i.w) dims[i.file] = [i.w, i.h];
  const small = proj.images.filter(i => dims[i.file] && Math.min(...dims[i.file]) < 768).length;
  if (!compared()) { const p = proj; compareImages().then(() => { if (proj === p && step === 2) renderStep2(); }); }
  groupSimilar();
  if (compared() && proj.meta.review) assignVerdicts();
  const alike = Object.keys(similar.of).length, left = n - alike;
  const tips = [
    [n >= 15 && n <= 40 ? 'ok' : n >= 8 ? 'warn' : 'bad', `${n} image${n === 1 ? '' : 's'}. Aim for 15–40`],
    ...(n ? [[small ? 'warn' : 'ok', small ? `${small} image${small === 1 ? ' is' : 's are'} smaller than 768 px and may look blurry in results` : 'Image sizes are suitable. No cropping needed']] : []),
    ...(alike ? [['warn', `${alike} image${alike === 1 ? ' looks' : 's look'} nearly the same as another. Repeated images make the LoRA copy them.${left < 15 ? ` Without ${alike === 1 ? 'it' : 'them'}, ${left} image${left === 1 ? ' is' : 's are'} left, so add more varied ones.` : ''} <button class="btn tiny" id="trSimilar">Set aside ${alike} similar image${alike === 1 ? '' : 's'}…</button>`]] : []),
    ...(() => {
      const bad = proj.images.filter(i => i.real && !SAFE_FORMATS.includes(i.real));
      if (!bad.length) return [];
      const kinds = [...new Set(bad.map(i => i.real.toUpperCase()))].join('/');
      return [['bad', `${bad.length} image${bad.length === 1 ? ' is' : 's are'} ${kinds} format, even if named .jpg. The trainers and the vision model may not read them. <button class="btn tiny primary" id="trFixFormats">Convert to real JPG</button>`]];
    })(),
    ['', kindOf(proj.meta).tip],
  ];
  $('#trTips').innerHTML = tips.map(([c, t]) => `<div class="${c}">${c === 'ok' ? 'OK: ' : c === 'warn' ? 'Check: ' : c === 'bad' ? 'Problem: ' : ''}${t}</div>`).join('');
  if ($('#trSimilar')) { $('#trSimilar').onclick = setAsideSimilar; $('#trSimilar').disabled = reviewing; }
  if ($('#trFixFormats')) $('#trFixFormats').onclick = convertBadFormats;
  $('#trClearAll').hidden = !proj.name || !(proj.images.length + (proj.rejected || []).length);
  const rv = proj.meta.review || {}, refs = proj.meta.refs || [];
  // After an AI review: starred references first, then best-ranked to worst, then any not reviewed.
  // While a review runs the grid keeps its order, so pictures don't jump around under the pointer.
  const group = i => refs.includes(i.file) ? 0 : rv[i.file]?.rank ? 1 : 2;
  // Similar images sit right after the best one of their group.
  const sorted = proj.images.filter(i => !similar.of[i.file]).sort((a, b) =>
    group(a) - group(b) || (group(a) === 1 ? rv[a.file].rank - rv[b.file].rank : 0));
  const shown = reviewing ? proj.images : sorted.flatMap(i => [i, ...proj.images.filter(x => similar.of[x.file] === i.file)]);
  $('#trGrid').innerHTML = shown.map(i => {
    const d = dims[i.file], sm = d && Math.min(...d) < 768;
    const r = rv[i.file], isRef = refs.includes(i.file);
    const lead = similar.of[i.file], best = similar.count[i.file] ? `Best of ${similar.count[i.file]}` : '';
    const vd = isRef ? `<span class="vd keep" data-asset="A029">Reference${best ? ' · ' + best : ''}</span>`
      : lead ? `<span class="vd similar" data-note="${esc(similarNote(i.file))}">Similar</span>`
      : r ? `<span class="vd ${r.verdict}" data-note="${esc(reviewNote(r))}">${VERDICT[r.verdict]} ${r.score.toFixed(1)} · ${best ? best + ' · ' : ''}${r.over ? 'over max · ' : ''}${esc(r.reason)}</span>`
      : i.real && !SAFE_FORMATS.includes(i.real) ? `<span class="flag" title="This file is really ${i.real.toUpperCase()} inside">${i.real.toUpperCase()} file</span>`
      : best ? `<span class="vd keep" data-note="${esc(bestNote(i.file))}">${best}</span>`
      : sm ? `<span class="flag">${d[0]}×${d[1]}</span>` : '';
    const kept = (proj.meta.simKeep || []).includes(i.file);
    const keep = lead || kept && !isRef ? `<button class="sim-keep ${kept ? 'on' : ''}" data-keep="${esc(i.file)}" aria-pressed="${kept}" aria-label="Keep similar image ${esc(i.file)}" title="${kept ? 'Kept even though it looks like another image (click to undo)' : 'Keep this image too'}">${kept ? 'Kept' : 'Keep'}</button>` : '';
    return `<div class="tr-thumb ${sm && !r ? 'warn' : ''} ${isRef ? 'ref' : ''} ${lead ? 'similar' : r && !isRef ? r.verdict : ''} ${keep ? 'has-keep' : ''}" data-tf="${esc(i.file)}"><img loading="lazy" decoding="async" src="${thumbUrl(i.file)}" alt="${esc(i.file)}" data-f="${esc(i.file)}" data-full="${imgUrl(i.file)}">
      <button class="star ${isRef ? 'on' : ''}" data-star="${esc(i.file)}" aria-pressed="${isRef}" aria-label="Reference image: ${esc(i.file)}" title="${isRef ? 'Reference image (click to unmark)' : 'Mark as a reference: the look you want'}" data-asset="A029">${isRef ? 'Starred' : 'Star'}</button>
      ${vd}${keep}<button data-rm="${esc(i.file)}" aria-label="Remove ${esc(i.file)} from dataset" title="Remove from dataset" data-asset="A013">Remove</button></div>`;
  }).join('');
  renderReviewPanel();
  $$('#trGrid img').forEach(img => img.onload = () => {
    const f = img.dataset.f;
    // The grid shows 384px previews, so a measured size is only the real one when the preview is smaller
    // than that (previews are never enlarged). Otherwise wait for the server's size.
    if (!dims[f] && Math.max(img.naturalWidth, img.naturalHeight) < 384) { dims[f] = [img.naturalWidth, img.naturalHeight]; clearTimeout(renderStep2.t); renderStep2.t = setTimeout(() => step === 2 && renderStep2(), 300); }
  });
}
$('#trGrid').onclick = async e => {
  const st = e.target.closest('[data-star]');
  if (st) {
    // Only stars on pictures still in the project count (older versions left removed pictures starred).
    const refs = (proj.meta.refs || []).filter(x => proj.images.some(i => i.file === x)), f = st.dataset.star;
    if (refs.includes(f)) proj.meta.refs = refs.filter(x => x !== f);
    else if (refs.length >= 3) return toast('You can mark up to 3 reference images. Unmark one first.', { kind: 'warn' });
    else proj.meta.refs = [...refs, f];
    await saveMeta(); renderStep2(); return;
  }
  const kp = e.target.closest('[data-keep]');
  if (kp) {
    const f = kp.dataset.keep, kept = (proj.meta.simKeep || []).filter(x => proj.images.some(i => i.file === x));
    proj.meta.simKeep = kept.includes(f) ? kept.filter(x => x !== f) : [...kept, f];
    renderStep2(); $(`[data-keep="${CSS.escape(f)}"]`)?.focus();
    try { await saveMeta(); } catch (err) { toastError("Couldn't save the choice", err); }
    return;
  }
  const rm = e.target.closest('[data-rm]');
  if (rm) {
    const f = rm.dataset.rm;
    await post('remove_image', { name: proj.name, file: f });
    proj.images = proj.images.filter(i => i.file !== f);
    if ((proj.meta.refs || []).includes(f)) { proj.meta.refs = proj.meta.refs.filter(x => x !== f); await saveMeta(); }   // a removed picture can't stay a starred reference
    renderStep2(); refreshSide(); return;
  }
  const img = e.target.closest('img[data-full]'); if (img) openLightbox(img.dataset.full, '', undefined, reviewPanel(img.dataset.f));
};
// Clear all images: for starting the picking over. The files are parked (not deleted) so Undo brings them back.
$('#trClearAll').onclick = async () => {
  const name = proj.name, n = proj.images.length, aside = (proj.rejected || []).length;
  const what = `${n} image${n === 1 ? '' : 's'}${aside ? ` and ${aside} set-aside one${aside === 1 ? '' : 's'}` : ''}`;
  if (!await askConfirm(`Their captions, starred references and AI review scores go too. You can undo this right after.`,
    { title: `Clear all ${what} from “${name}”?`, ok: 'Clear all', danger: true })) return;
  const before = { refs: proj.meta.refs, review: proj.meta.review, simKeep: proj.meta.simKeep, simBest: proj.meta.simBest };
  try { await post('clear_images', { name }); }
  catch (e) { return toastError("Couldn't clear the images", e); }
  await saveMeta({ refs: [], review: {}, simKeep: [], simBest: [] });
  await openProject(name); goStep(2);
  toast(`Cleared ${what}. The project is empty and ready for new pictures.`, { action: { label: 'Undo', fn: async () => {
    try { await post('undo_clear', { name }); }
    catch (e) { return toastError("Couldn't bring the images back", e); }
    if (proj?.name === name) { await saveMeta(before); await openProject(name); goStep(2); }
    toast(`${what[0].toUpperCase() + what.slice(1)} are back.`, { kind: 'ok' });
  } } });
};
const toB64 = blob => new Promise(res => { const r = new FileReader(); r.onload = () => res(r.result); r.readAsDataURL(blob); });

// ==== AI review
// Every image gets its own request (no context limit): the vision model scores it on the user's focus,
// optionally against starred reference images, plus technical quality. Then all images are ranked and the
// "keep at least N" floor decides what may be set aside. Nothing is ever rejected below that number.
const REVIEW_SCHEMA = {
  type: 'object',
  properties: {
    focus: { type: 'integer', minimum: 1, maximum: 10 },
    match: { type: 'integer', minimum: 1, maximum: 10 },
    quality: { type: 'integer', minimum: 1, maximum: 10 },
    issues: { type: 'array', items: { type: 'string' } },
    reason: { type: 'string' },
  },
  required: ['focus', 'quality', 'issues', 'reason'],
};
const HARD_ISSUE = /watermark|signature|logo|text overlay|caption text|blurr?y|out of focus|low[- ]?res|pixelat|jpeg artifact|heavily compressed|cropped|cut off/i;
let reviewing = false;

function reviewSig() {   // reviews are only reused if the focus and references are unchanged
  return JSON.stringify([($('#rvFocus').value || '').trim(), [...(proj.meta.refs || [])].sort()]);
}
/** Any dataset image to a standard JPEG (≤ maxSide px) for the vision model.
 *  Ollama can't read some formats (notably AVIF, which web downloads often are even when named .jpg);
 *  the browser can, so it re-encodes them. Transparent areas become white instead of black. */
async function imageForModel(file, maxSide = 1024) {
  const img = new Image(); img.src = imgUrl(file);
  try { await img.decode(); }
  catch {
    const real = proj.images.find(i => i.file === file)?.real;
    throw new Error(`can't read "${file}"${real && real !== 'unknown' ? ` (it's really a ${real.toUpperCase()} file)` : ''}. Remove it or replace it with a JPG/PNG`);
  }
  const k = Math.min(1, maxSide / Math.max(img.naturalWidth, img.naturalHeight));
  const c = document.createElement('canvas'); c.width = Math.round(img.naturalWidth * k); c.height = Math.round(img.naturalHeight * k);
  const g = c.getContext('2d'); g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height);
  g.drawImage(img, 0, 0, c.width, c.height);
  return c.toDataURL('image/jpeg', 0.92).split(',')[1];
}
const shrinkForReview = file => imageForModel(file, 1024);
// "this model has no vision": the only error worth stopping a whole batch for
const NO_VISION = /does not support (images|vision)|multimodal|no vision|image input is not supported/i;
function reviewPrompt(focus, nRefs) {
  const m = proj.meta, kind = judgeOf(m);
  return `You review candidate training images for an image-generation LoRA (${teachLine(m)}).
The user cares most about: ${focus}
${nRefs ? `The first ${nRefs} image(s) are ${kind.refs}. The LAST image is the CANDIDATE.` : 'You are shown one CANDIDATE image.'}
${kind.about} The one exception is anything named in what the user cares most about.
Score the CANDIDATE honestly, using the whole 1-10 scale (5 = average, 9-10 = excellent, 1-3 = poor):
- focus: how well the candidate shows what the user cares about — clear, detailed and representative of it.
${nRefs ? `- match: ${kind.style}\n` : ''}- quality: technical quality — sharpness, resolution, artifacts, compression, watermarks/text/logos, awkward cropping.
- issues: short concrete problems (e.g. "watermark bottom-right", "blurry face"); empty if none.
- reason: ${kind.reason}
Judge only the candidate. Reply with JSON only.`;
}
function combine(r, hasRefs) {
  let s = hasRefs && r.match != null ? 0.45 * r.focus + 0.35 * r.match + 0.2 * r.quality : 0.7 * r.focus + 0.3 * r.quality;
  const hard = (r.issues || []).filter(x => HARD_ISSUE.test(x)).length;
  return Math.max(1, s - Math.min(2, hard));
}
const keepRange = () => {
  const min = Math.max(1, +$('#rvMin').value || 15);
  const max = Math.max(min, +$('#rvMax').value || Math.max(min, 20));
  return [min, max];
};
/** Rank everything and assign verdicts so the kept set lands in [min, max]:
 *  ranks 1..min are always kept (weak ones shown as "maybe"); min..max are kept unless they score badly;
 *  everything ranked past max is set aside. Similar images are set aside too and don't count toward either number. Starred references always stay and count toward both numbers. */
function assignVerdicts() {
  const rv = proj.meta.review || {}, refs = (proj.meta.refs || []).filter(f => proj.images.some(i => i.file === f));
  const [min, max] = keepRange();
  for (const f in similar.of) if (rv[f]) Object.assign(rv[f], { verdict: 'reject', rank: 0, over: false });
  const ranked = proj.images.filter(i => rv[i.file] && !refs.includes(i.file) && !similar.of[i.file]).map(i => i.file)
    .sort((a, b) => rv[b].score - rv[a].score);
  const protectedSlots = Math.max(0, min - refs.length), maxSlots = Math.max(0, max - refs.length);
  ranked.forEach((f, i) => {
    const s = rv[f].score;
    rv[f].over = i >= maxSlots;
    rv[f].verdict = i < protectedSlots ? (s >= 6.5 ? 'keep' : 'maybe')
      : i < maxSlots ? (s >= 7 ? 'keep' : s >= 5 ? 'maybe' : 'reject')
      : 'reject';
    rv[f].rank = i + 1;
  });
}
// "rejected", "similar" or both, for the button that sets them aside.
function asideWord(list) {
  const n = list.filter(i => similar.of[i.file]).length;
  return !n ? 'rejected' : n === list.length ? 'similar' : 'rejected and similar';
}
/** When the best two of a similar group score about the same, show the model both and let it choose.
 *  It's asked twice with the order swapped; if the answers differ, the scores decide. */
const PICK_SCHEMA = { type: 'object', properties: { better: { type: 'integer', enum: [1, 2] }, reason: { type: 'string' } }, required: ['better', 'reason'] };
async function chooseBest(model, focus, status) {
  const rv = proj.meta.review, refs = proj.meta.refs || [];
  await compareImages(); groupSimilar();
  const close = Object.keys(similar.count).filter(f => !refs.includes(f) && rv[f]).map(a => {
    const b = Object.keys(similar.of).filter(f => similar.of[f] === a && rv[f]).sort((x, y) => rv[y].score - rv[x].score)[0];
    return b && rv[a].score - rv[b].score <= 1 ? [a, b] : null;
  }).filter(Boolean);
  const won = [];
  for (const [n, [a, b]] of close.entries()) {
    if (!reviewing) break;
    status.textContent = `Comparing similar images ${n + 1} / ${close.length}`;
    try {
      const A = await shrinkForReview(a), B = await shrinkForReview(b);
      const ask = async (images) => {
        const raw = await ollamaOnce(model, [
          { role: 'system', content: `Two nearly identical images could be used to train an image-generation LoRA (${teachLine(proj.meta)}). Only one will be used.
The user cares most about: ${focus}
Choose the better training image: the one that shows this more clearly, is sharper, and has fewer artifacts, watermarks and cut-off parts. "better" is 1 for the first image and 2 for the second. Give a short reason. Reply with JSON only.` },
          { role: 'user', content: 'Which image is better, 1 or 2?', images },
        ], { temperature: 0.1, maxTokens: 300, format: PICK_SCHEMA });
        return +JSON.parse(splitThink(raw).rest).better;
      };
      if (await ask([A, B]) === 2 && reviewing && await ask([B, A]) === 1) won.push(b);
    } catch (e) { (window.__reviewFails = window.__reviewFails || []).push(`${a} and ${b}: ${e.message}`); }   // the scores decide this one
  }
  proj.meta.simBest = won; groupSimilar();
}
function renderReviewPanel() {
  const m = proj.meta;
  if (!$('#rvFocus').value) $('#rvFocus').value = m.focus || focusOf(m);
  if (!$('#rvMin').value) $('#rvMin').value = m.keepMin || 15;
  if (!$('#rvMax').value) $('#rvMax').value = m.keepMax || Math.max(+$('#rvMin').value || 15, 20);
  const sel = $('#rvModel'), want = LS.get('capModel', '');
  if (!sel.options.length) {
    sel.innerHTML = models.map(modelOption).join('');
    sel.value = pickVisionModel(want);
  }
  const rv = m.review || {}, sig = reviewSig();
  const todo = proj.images.filter(i => !(m.refs || []).includes(i.file) && rv[i.file]?.sig !== sig).length;
  if (!reviewing) setLabel($('#rvRun'), todo ? `Review ${todo === proj.images.length ? 'all' : todo} image${todo === 1 ? '' : 's'}` : 'Review all again');
  const rej = proj.images.filter(i => rv[i.file]?.verdict === 'reject' && !(m.refs || []).includes(i.file));
  $('#rvApply').hidden = !rej.length || reviewing;
  $('#rvApply').textContent = `Set aside ${rej.length} ${asideWord(rej)} image${rej.length === 1 ? '' : 's'}`;
  $('#rvRestore').hidden = !(proj.rejected || []).length;
  $('#rvRestore').textContent = `Restore ${proj.rejected?.length || 0} set-aside image${proj.rejected?.length === 1 ? '' : 's'}`;
}

$('#rvRun').onclick = async () => {
  if (reviewing) { if (!tooSoonToStop('review')) reviewing = false; return; }
  const focus = $('#rvFocus').value.trim();
  if (!focus) return fieldError($('#rvFocus'), 'Say what matters most (for example "realistic skin texture"), so the review knows what to judge.');
  const model = $('#rvModel').value; LS.set('capModel', model);
  const min = Math.max(1, +$('#rvMin').value || 15);
  proj.meta.review = proj.meta.review || {};
  const refs = (proj.meta.refs || []).filter(f => proj.images.some(i => i.file === f));
  const sig = reviewSig();
  const all = $('#rvRun').textContent.startsWith('Review all again');
  const todo = proj.images.filter(i => !refs.includes(i.file) && (all || proj.meta.review[i.file]?.sig !== sig));
  if (!todo.length) return;
  reviewing = true; markStarted('review'); setLabel($('#rvRun'), 'Stop'); $('#rvApply').hidden = true;
  const status = $('#rvStatus'); const t0 = Date.now(); let n = 0, failed = 0; window.__reviewFails = [];
  try {
    const refB64 = await Promise.all(refs.map(shrinkForReview));
    for (const it of todo) {
      if (!reviewing) break;
      const cell = $(`.tr-thumb[data-tf="${CSS.escape(it.file)}"]`); cell?.classList.add('busy');
      const eta = n ? ` · about ${fmtDur((Date.now() - t0) / 1000 / n * (todo.length - n))} left` : ' · the first one loads the model';
      status.textContent = `Reviewing ${n + 1} / ${todo.length}${eta}`;
      try {
        const raw = await ollamaOnce(model, [
          { role: 'system', content: reviewPrompt(focus, refB64.length) },
          { role: 'user', content: refB64.length ? `Score only the last image. ${judgeOf(proj.meta).about}` : 'Score this image.', images: [...refB64, await shrinkForReview(it.file)] },
        ], { temperature: 0.1, maxTokens: 600, format: REVIEW_SCHEMA });
        const r = JSON.parse(splitThink(raw).rest);
        // A reply without real scores must not turn into a made-up "5 / maybe": count it as not reviewed.
        const num = v => v != null && v !== '' && Number.isFinite(+v);
        if (!num(r?.focus) || !num(r?.quality)) throw new Error("the model's answer had no scores");
        const clamp = v => Math.max(1, Math.min(10, Math.round(+v || 5)));
        const res = { focus: clamp(r.focus), quality: clamp(r.quality), issues: (r.issues || []).slice(0, 4).map(String), reason: String(r.reason || '').trim(), sig };
        if (refB64.length) res.match = clamp(r.match);
        res.score = combine(res, refB64.length > 0);
        proj.meta.review[it.file] = res;
      } catch (e) {
        failed++;
        delete proj.meta.review[it.file];   // an old score for this image would no longer match what was asked
        if (NO_VISION.test(e.message)) throw new Error(e.message + '. Choose a model with vision.');
        (window.__reviewFails = window.__reviewFails || []).push(`${it.file}: ${e.message}`);
      }
      n++;
      assignVerdicts(); cell?.classList.remove('busy');
      if (n % 3 === 0 || n === todo.length) { await saveMeta({ focus, keepMin: keepRange()[0], keepMax: keepRange()[1] }); }
      renderStep2();
    }
    if (n > failed) await chooseBest(model, focus, status);
    assignVerdicts();
    await saveMeta({ focus, keepMin: keepRange()[0], keepMax: keepRange()[1], review: proj.meta.review });
    const v = { keep: 0, maybe: 0, reject: 0 };
    proj.images.forEach(i => { const r = proj.meta.review[i.file]; if (r && !refs.includes(i.file) && !similar.of[i.file]) v[r.verdict]++; });
    const alike = Object.keys(similar.of).length, unique = proj.images.length - alike;
    const done = n - failed;
    if (!done && failed) {
      status.innerHTML = `<span class="err" data-asset="A031">Problem: None of the ${failed} image${failed === 1 ? '' : 's'} could be reviewed. Try another vision model (it has to answer with scores).</span><br>${window.__reviewFails.slice(0, 3).map(esc).join('<br>')}`;
      return;
    }
    status.innerHTML = `${reviewing ? 'Reviewed' : 'Stopped after'} ${done} image${done === 1 ? '' : 's'} for “${esc(focus)}”: ` +
      `<b class="t-done">${v.keep} keep</b> · <b class="t-wait">${v.maybe} maybe</b> · <b class="t-danger">${v.reject} reject</b>` +
      (alike ? ` · <b class="t-wait">${alike} similar</b>` : '') +
      (refs.length ? ` · ${refs.length} reference${refs.length > 1 ? 's' : ''}` : '') +
      `. Keeping ${Math.min(keepRange()[0], unique)}–${keepRange()[1]} images: the best ${Math.min(keepRange()[0], unique)} always stay, anything ranked past ${keepRange()[1]} is set aside.` +
      (failed ? `<br><span class="err" data-asset="A031">Problem: ${failed} couldn't be reviewed (they're kept and not ranked):</span> ${window.__reviewFails.map(esc).join('<br>')}` : '') +
      (unique < min ? ` <span class="t-wait">${alike ? `Without the similar ones you have ${unique} image${unique === 1 ? '' : 's'}, fewer than ${min}. Add more varied ones.` : `You have fewer than ${min} images, so nothing is rejected. Add more to choose from.`}</span>` : '') +
      '<br><span class="small">Hover an image for its scores and reason. Scores are the model\'s opinion, so review them before you decide.</span>';
  } catch (e) {
    status.innerHTML = `<span class="err" data-asset="A031">Problem: ${esc(e.message)}</span>`;
  } finally {
    reviewing = false; $$('.tr-thumb.busy').forEach(c => c.classList.remove('busy')); renderStep2();
  }
};
for (const id of ['#rvMin', '#rvMax']) $(id).addEventListener('change', async () => {
  const [min, max] = keepRange();
  $('#rvMin').value = min; $('#rvMax').value = max;          // keep min <= max
  assignVerdicts(); await saveMeta({ keepMin: min, keepMax: max }); renderStep2();
});
$('#rvFocus').addEventListener('change', () => saveMeta({ focus: $('#rvFocus').value.trim() }).then(renderReviewPanel));
$('#rvApply').onclick = async () => {
  const rv = proj.meta.review || {};
  const files = proj.images.filter(i => rv[i.file]?.verdict === 'reject' && !(proj.meta.refs || []).includes(i.file)).map(i => i.file);
  if (!files.length) return;
  const left = proj.images.length - files.length;
  if (!await askConfirm(`${left} will remain. You can restore the others until you close Lumi. After that, they go to the Recycle Bin.`,
    { title: `Set aside ${files.length} ${asideWord(files.map(file => ({ file })))} image${files.length > 1 ? 's' : ''}?`, ok: 'Set them aside' })) return;
  try { await setAside(files); } catch (e) { toastError("Couldn't set the images aside", e); }
};
$('#rvRestore').onclick = async () => {
  try {
    await post('restore_rejected', { name: proj.name });
    const d = await api('/api/train/dataset/' + encodeURIComponent(proj.name));
    proj.images = d.images; proj.rejected = d.rejected || [];
    assignVerdicts(); renderStep2(); refreshSide();
  } catch (e) { toastError("Couldn't restore the images", e); }
};
// ---- image formats: the trainers and Ollama reliably read JPEG/PNG/WebP. Anything else (AVIF, often hiding
// behind a .jpg name, HEIC, GIF, BMP…) is re-encoded to a real JPEG in the browser.
const SAFE_FORMATS = ['jpeg', 'png', 'webp'];
async function sniffBlob(blob) {
  const h = new Uint8Array(await blob.slice(0, 16).arrayBuffer());
  const s = (a, b) => String.fromCharCode(...h.slice(a, b));
  if (h[0] === 0xff && h[1] === 0xd8 && h[2] === 0xff) return 'jpeg';
  if (h[0] === 0x89 && s(1, 4) === 'PNG') return 'png';
  if (s(0, 4) === 'RIFF' && s(8, 12) === 'WEBP') return 'webp';
  if (s(0, 4) === 'GIF8') return 'gif';
  if (s(4, 8) === 'ftyp') return /^avi[fs]$/.test(s(8, 12)) ? 'avif' : 'heic';
  if (s(0, 2) === 'BM') return 'bmp';
  return 'unknown';
}
async function toRealJpeg(source) {   // Blob/File or URL to JPEG data URL at full size
  const blob = typeof source === 'string' ? await (await fetch(source)).blob() : source;
  let bmp;
  try { bmp = await createImageBitmap(blob); }
  catch { throw new Error("the browser can't open this format (HEIC isn't supported in Chrome, so export it as JPG first)"); }
  const c = document.createElement('canvas'); c.width = bmp.width; c.height = bmp.height;
  const g = c.getContext('2d'); g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height); g.drawImage(bmp, 0, 0);
  return c.toDataURL('image/jpeg', 0.95);
}

async function addFiles(files) {
  const list = [...files].filter(f => f.type.startsWith('image/') || /\.(avif|heic|heif|jpe?g|png|webp|gif|bmp)$/i.test(f.name));
  $('#trCount').textContent = '';
  let done = 0, converted = 0;
  const failed = [];
  for (const f of list) {
    $('#trCount').textContent = `Adding ${++done}/${list.length}…`;
    try {
      const real = await sniffBlob(f);
      let data, filename = f.name;
      if (SAFE_FORMATS.includes(real)) data = await toB64(f);
      else { data = await toRealJpeg(f); filename = f.name.replace(/\.[^.]+$/, '') + '.jpg'; converted++; }
      // A big batch can hit a brief connection hiccup: try the same image again a few times before giving up.
      let r;
      for (let attempt = 1; ; attempt++) {
        try { r = await post('add_image', { name: proj.name, filename, data }); break; }
        catch (e) {
          if (attempt >= 4 || !/reach the Lumi server/.test(e.message)) throw e;
          $('#trCount').textContent = `Adding ${done}/${list.length}… (connection interrupted, retrying)`;
          await new Promise(res => setTimeout(res, 800 * attempt));
        }
      }
      proj.images.push({ file: r.file, caption: '', size: f.size, real: SAFE_FORMATS.includes(real) ? real : 'jpeg' });
    } catch (e) {
      if (/out of date|reach the Lumi server/.test(e.message)) {   // server problem: stop, and say how far it got
        const added = done - 1 - failed.length;
        toastError('', new Error(`${e.message}\n${added} of ${list.length} images were added before this. Adding the same pictures again would make copies, so choose only the rest.`));
        break;
      }
      failed.push(`${f.name}: ${e.message}`);                                                          // bad file: skip it
    }
  }
  renderStep2(); refreshSide();
  $('#trCount').textContent = [converted && `${converted} converted to JPG`, failed.length && `${failed.length} skipped`].filter(Boolean).join(' · ');
  if (failed.length) toast(`${failed.length} image${failed.length > 1 ? 's' : ''} couldn't be added:\n${failed.slice(0, 6).join('\n')}${failed.length > 6 ? '\n…' : ''}`, { kind: 'error' });
}

async function convertBadFormats() {
  const bad = proj.images.filter(i => i.real && !SAFE_FORMATS.includes(i.real));
  const btn = $('#trFixFormats'); btn.disabled = true;
  const failed = [];
  for (const [k, it] of bad.entries()) {
    setLabel(btn, `Converting ${k + 1}/${bad.length}…`);
    try {
      const r = await post('replace_image', { name: proj.name, file: it.file, data: await toRealJpeg(imgUrl(it.file)) });
      it.real = r.real;
    } catch (e) { failed.push(`${it.file}: ${e.message}`); }
  }
  btn.disabled = false;
  renderStep2();
  if (failed.length) toast(`${failed.length} image${failed.length > 1 ? 's' : ''} couldn't be converted:\n${failed.slice(0, 6).join('\n')}${failed.length > 6 ? '\n…' : ''}`, { kind: 'error' });
}
window.trAddFiles = addFiles;   // files dropped anywhere on the LoRA tab (app.js)
$('#trAddFiles').onclick = () => $('#trFiles').click();
$('#trFiles').onchange = e => { addFiles(e.target.files); e.target.value = ''; };
const drop = $('#trDrop');
drop.ondragover = e => { e.preventDefault(); drop.classList.add('drag'); };
drop.ondragleave = () => drop.classList.remove('drag');
drop.ondrop = e => { e.preventDefault(); drop.classList.remove('drag'); addFiles(e.dataTransfer.files); };

$('#trAddGallery').onclick = () => {
  const box = $('#trGalleryPick');
  if (!box.hidden) { box.hidden = true; return; }
  if (!gallery.length) return toast('Your gallery is empty. Create images first, or add files.');
  box.innerHTML = `<div class="between mb-2 row gap"><b>Choose images from your gallery</b>
    <span><button class="btn tiny" id="gpAll">Select all</button> <button class="btn tiny primary" id="gpAdd">Add selected</button></span></div>
    <div class="tr-grid">${gallery.map(g => `<div class="tr-thumb" data-u="${esc(g.url)}"><img loading="lazy" decoding="async" src="${esc(thumbOf(g.url))}" alt=""></div>`).join('')}</div>`;
  box.hidden = false;
  box.querySelector('.tr-grid').onclick = e => { const t = e.target.closest('[data-u]'); if (t) t.classList.toggle('pick'); };
  $('#gpAll').onclick = () => $$('#trGalleryPick [data-u]').forEach(t => t.classList.add('pick'));
  $('#gpAdd').onclick = async () => {
    const urls = $$('#trGalleryPick .pick').map(t => t.dataset.u);
    box.hidden = true;
    const files = [];
    for (const u of urls) { const b = await (await fetch(u)).blob(); files.push(new File([b], 'gallery.png', { type: b.type || 'image/png' })); }
    addFiles(files);
  };
};

// ==== Step 3
/** A caption counts only if it says something beyond the trigger/class prefix: an empty reply saved as just
 *  "trigger, class," must still count as missing for "Auto-caption missing". */
function hasCaption(i, m = proj.meta) {
  const rest = (i.caption || '').toLowerCase()
    .replace(m.trigger ? m.trigger.toLowerCase() : '', '').replace(m.classword ? m.classword.toLowerCase() : '', '');
  return /[\p{L}\p{N}]{2,}/u.test(rest);
}
// Caption format follows how each model reads prompts. SDXL-based models (Illustrious, Pony, NoobAI) and SD 1.5
// were trained on comma-separated tags. Qwen Image, FLUX.1, Chroma, SD 3.5, Z-Image and Lumina 2 read prompts
// with language models (Qwen VL, T5, Qwen3, Gemma), so their captions are plain sentences. Lumina 2 can't be
// trained yet; its entry is there for when it can.
const CAP_TAGS = { how: 'as comma-separated phrases or tags, max 40 words', tokens: 160, prose: false };
const CAP_SENTENCES = { how: 'in one or two plain English sentences, max 60 words', tokens: 240, prose: true };
const CAP_FORMAT = {
  sdxl: CAP_TAGS, pony: CAP_TAGS, noobai: CAP_TAGS, sd15: CAP_TAGS,
  qwen21: CAP_SENTENCES, flux1: CAP_SENTENCES, chroma: CAP_SENTENCES, sd35: CAP_SENTENCES, zimage: CAP_SENTENCES, lumina2: CAP_SENTENCES,
};
const capFormat = fam => CAP_FORMAT[fam] || CAP_TAGS;
function renderStep3() {
  const m = proj.meta;
  const K = kindOf(m);
  $('#trCapHelp').innerHTML = K.help ? K.help(m)
    : `Captions start with <b>${esc(capPrefix(m))}</b> and describe everything else in each picture, the art style included, but not ${esc(K.learns)}, so that gets attached to the trigger word.`;
  const typeLabel = esc(MODEL_TYPES[m.family]?.label || MODEL_TYPES.sdxl.label);
  $('#trCapHelp').innerHTML += capFormat(m.family).prose
    ? ` <br>For ${typeLabel}, captions are written as one or two <b>plain sentences</b>.`
    : ` <br>For ${typeLabel}, captions are written as short <b>comma-separated tags</b>.`;
  const sel = $('#trCapModel'), want = LS.get('capModel', '');
  sel.innerHTML = models.map(modelOption).join('');
  sel.value = pickVisionModel(want);
  $('#trCaps').innerHTML = proj.images.map(i => `<div class="tr-cap" data-f="${esc(i.file)}">
      <img loading="lazy" decoding="async" src="${thumbUrl(i.file)}" data-full="${imgUrl(i.file)}" alt="${esc(i.file)}">
      <textarea class="input" placeholder="(no caption yet)" aria-label="Caption for ${esc(i.file)}">${esc(i.caption)}</textarea></div>`).join('');
}
$('#trCapModel').onchange = e => LS.set('capModel', e.target.value);
// When Lumi learns which models can see pictures, a menu still on its automatic choice moves to the first of them.
window.trVisionChanged = () => {
  if (models.includes(LS.get('capModel', ''))) return;
  for (const sel of [$('#trCapModel'), $('#rvModel')]) if (sel.options.length) sel.value = pickVisionModel('');
};
$('#trCaps').addEventListener('change', async e => {
  const row = e.target.closest('.tr-cap'); if (!row) return;
  const it = proj.images.find(i => i.file === row.dataset.f), before = it.caption, cap = e.target.value.trim();
  try { await post('caption', { name: proj.name, file: it.file, caption: cap }); it.caption = cap; }
  catch (err) { e.target.value = before; toastError("Couldn't save the caption", err); }   // the saved caption stays
});
$('#trCaps').addEventListener('click', e => { if (e.target.matches('img[data-full]')) openLightbox(e.target.dataset.full, ''); });

let capping = false;
async function autoCaption(all) {
  if (capping) { if (!tooSoonToStop('caption')) capping = false; return; }
  const todo = proj.images.filter(i => all || !hasCaption(i));
  if (!todo.length) return toast('All images already have captions. Use "Rewrite all captions" to replace them.');
  if (all && !await askConfirm('Captions you wrote or edited yourself are replaced too.', { title: `Rewrite all ${todo.length} captions?`, ok: 'Rewrite all' })) return;
  const model = $('#trCapModel').value;
  const m = proj.meta, name = proj.name;   // the project this run belongs to, even if you open another one
  const fmt = capFormat(m.family);
  const sys = kindOf(m).cap(m.trigger, partOf(m)?.noun || m.classword || '', fmt, partOf(m));
  capping = true; markStarted('caption');
  const btn = all ? $('#trRecap') : $('#trAutoCap'); const label = btn.textContent; setLabel(btn, 'Stop');
  let n = 0, done = 0, stoppedFor = '';
  const failed = [];
  try {
    for (const it of todo) {
      if (!capping) break;
      if (proj.name !== name) { stoppedFor = 'you opened another project'; break; }
      const row = $(`.tr-cap[data-f="${CSS.escape(it.file)}"]`);
      row?.classList.add('busy');
      $('#trCapStatus').textContent = `Captioning ${++n}/${todo.length}… (first one loads the model)${failed.length ? ` · ${failed.length} skipped` : ''}`;
      try {
        // Always send a re-encoded JPEG: works for every format the browser can open (AVIF included), and it's smaller.
        const b64 = await imageForModel(it.file, 1280);
        let cap = splitThink(await ollamaOnce(model, [{ role: 'system', content: sys }, { role: 'user', content: 'Caption this image.', images: [b64] }], { temperature: 0.3, maxTokens: fmt.tokens })).rest;
        cap = cap.replace(/^["'`\s]+|["'`\s]+$/g, '').replace(/^caption:\s*/i, '').replace(/\s*\n+\s*/g, ' ').trim();
        const prefix = capPrefix(m);
        if (!cap.toLowerCase().startsWith(m.trigger.toLowerCase())) cap = `${prefix}, ${cap}`;
        if (!hasCaption({ caption: cap }, m)) throw new Error('the model gave an empty caption (try again, or choose another model)');
        // Save first, retrying once on a connection hiccup; only then count it as captioned.
        try { await post('caption', { name, file: it.file, caption: cap }); }
        catch { await new Promise(r => setTimeout(r, 800)); await post('caption', { name, file: it.file, caption: cap }); }
        it.caption = cap;
        const live = proj.name === name && proj.images.find(i => i.file === it.file);   // the project may have been reloaded
        if (live) live.caption = cap;
        if (row?.isConnected) row.querySelector('textarea').value = cap;
        done++;
      } catch (e) {
        if (NO_VISION.test(e.message)) throw new Error(e.message + '. Choose a model with vision.');
        failed.push(`${it.file}: ${e.message}`);       // one bad file doesn't stop the rest
      } finally { row?.classList.remove('busy'); }
    }
    $('#trCapStatus').innerHTML = (stoppedFor ? `Stopped because ${stoppedFor} (${done} captioned in “${esc(name)}”).`
      : capping ? `Captioned ${done} image${done === 1 ? '' : 's'}. Review the captions and correct any mistakes.` : `Stopped after ${n} (${done} captioned).`) +
      (failed.length ? `<br><span class="err" data-asset="A031">Problem: ${failed.length} skipped:</span> ${failed.map(esc).join('<br>')}` : '');
  } catch (e) {
    $('#trCapStatus').innerHTML = `<span class="err" data-asset="A031">Problem: ${esc(e.message)}</span>`;
  } finally { capping = false; setLabel(btn, label); $$('.tr-cap.busy').forEach(r => r.classList.remove('busy')); }
}
$('#trAutoCap').onclick = () => autoCaption(false);
$('#trRecap').onclick = () => autoCaption(true);

// ==== Step 4
$('#trStrength').onclick = async e => { const b = e.target.closest('[data-st]'); if (!b) return; proj.meta.strength = b.dataset.st; proj.meta.overrides = {}; await saveMeta(); renderStep4(); };
const fmtDur = s => s < 90 ? `${Math.round(s)} s` : s < 5400 ? `${Math.round(s / 60)} min` : `${(s / 3600).toFixed(1)} h`;
function estimate(p, n) {
  if (byEpochs(proj.meta.family)) {   // speed: how much quicker a step is than SDXL at 1024 px
    const steps = Math.ceil(n / p.batch_size) * p.epochs, k = TRAIN_TYPES[proj.meta.family]?.speed || 1;
    const load = TRAIN_TYPES[proj.meta.family]?.load || 0;   // the bigger models take minutes to load
    return [steps, steps * 1.9 * k * (p.batch_size / 2) + 60 + load, steps * 2.4 * k + 120 + load];
  }
  // measured on a 16 GB card (low-VRAM mode): ~1.15 s/step at 512 px; 1024 px is roughly 3x slower
  const big = !Array.isArray(p.resolution) || Math.max(...p.resolution) >= 1024;
  return [p.steps, p.steps * (big ? 2.2 : 1.15) + 240, p.steps * (big ? 4 : 1.6) + 420];
}
async function renderStep4() {
  const m = proj.meta;
  $$('#trStrength button').forEach(b => b.classList.toggle('sel', b.dataset.st === (m.strength || 'balanced')));
  plan = await post('plan', { family: m.family, images: proj.images.length, strength: m.strength || 'balanced' });
  Object.assign(plan, m.overrides || {});
  const [steps, lo, hi] = estimate(plan, proj.images.length);
  const sd = byEpochs(m.family);
  $('#trPlan').innerHTML = `Training <b>${esc(FAM[m.family] || m.family)}</b> on <b>${proj.images.length}</b> images with trigger <b>${esc(m.trigger)}</b>.<br>
    ${sd ? `<b>${plan.epochs}</b> passes over your images (~${steps} steps), saving a version ${plan.save_every > 1 ? `every <b>${plan.save_every}</b> passes` : 'after each pass'}.`
         : `<b>${plan.steps}</b> steps, saving a version every <b>${plan.save_every}</b> steps.`}<br>
    Estimated time: <b>${fmtDur(lo)} – ${fmtDur(hi)}</b>${!sd ? ' (includes about 4 min to load Qwen and cache your images)'
      : TRAIN_TYPES[m.family]?.load ? ` (includes about ${Math.round(TRAIN_TYPES[m.family].load / 60)} min to load ${esc(MODEL_TYPES[m.family].label)} and cache your images)` : ''}.`;
  // Every setting the trainer accepts, with plain-language labels. kind: num | sel | chk | res
  const opt = (v, l) => `<option value="${v}">${l}</option>`;
  const F = sd ? [
    ['epochs', 'Passes (epochs)', 'num', 1],
    ...('save_every' in plan ? [['save_every', 'Save a version every N passes', 'num', 1]] : []),
    ['batch_size', 'Batch size', 'num', 1],
    ['learning_rate', 'Learning rate', 'num', 0.00001],
    ['rank', 'Rank (capacity)', 'num', 4],
    ['alpha', 'Alpha', 'num', 1],
    ['resolution', 'Resolution (px)', 'num', 64],
    ['precision', 'Precision', 'sel', [['bf16', 'bf16 (recommended)'], ['fp16', 'fp16'], ['fp32', 'fp32 (slow, more graphics memory)']]],
    ['optimizer', 'Optimizer', 'sel', [['adamw', 'AdamW'], ['adamw8bit', 'AdamW 8-bit (less graphics memory)'], ['adafactor', 'Adafactor'], ['prodigy', 'Prodigy (set LR to 1.0)']]],
    ['flip', 'Random flip: mirror images sometimes (avoid for text or one-sided details)', 'chk'],
    ['random_crop', 'Random crop: slight crop jitter for variety', 'chk'],
    ...('prediction' in plan ? [['prediction', 'Noise type (prediction)', 'sel', [['auto', 'Auto (read from the checkpoint)'], ['eps', 'Standard'], ['v', 'V-prediction']]]] : []),
  ] : [
    ['steps', 'Steps', 'num', 50],
    ['save_every', 'Save every N steps', 'num', 50],
    ['learning_rate', 'Learning rate', 'num', 0.00001],
    ['rank', 'Rank (capacity)', 'num', 4],
    ['alpha', 'Alpha', 'num', 1],
    ['batch_size', 'Batch size (2+ needs more graphics memory)', 'num', 1],
    ['resolution', 'Largest training size: pictures keep their own shape and are never upscaled', 'res'],
    ['precision', 'Precision', 'sel', [['bf16', 'bf16 (recommended)'], ['fp16', 'fp16']]],
    ['optimizer', 'Optimizer', 'sel', [['adamw8bit', 'AdamW 8-bit (recommended, less graphics memory)'], ['adamw', 'AdamW'], ['adafactor', 'Adafactor'], ['prodigy', 'Prodigy (set LR to 1.0)']]],
    ['flip', 'Random flip: adds mirrored copies (avoid for text or one-sided details)', 'chk'],
    ['random_crop', 'Random crop: slight crop jitter for variety', 'chk'],
    ['low_vram', 'Low graphics memory mode (recommended on 16 GB or less)', 'chk'],
  ];
  const maxRes = Array.isArray(plan.resolution) ? Math.max(...plan.resolution) : +plan.resolution;
  $('#trAdvBody').innerHTML = F.map(([k, l, kind, x]) => {
    if (kind === 'chk') return `<div class="span-all checkline"><label><input type="checkbox" data-o="${k}" data-kind="chk" ${plan[k] ? 'checked' : ''}> ${l}</label></div>`;
    if (kind === 'sel') return `<div><label>${l}</label><select class="input" aria-label="${l}" data-o="${k}" data-kind="sel">${x.map(([v, t]) => opt(v, t)).join('')}</select></div>`;
    if (kind === 'res') return `<div class="span-all"><label>${l}</label><select class="w-select input" data-o="${k}" data-kind="res">
      ${opt(512, '512 px (fastest)')}${opt(768, '768 px (faster, less graphics memory)')}${opt(1024, '1024 px (recommended)')}${opt(1280, '1280 px (more graphics memory, slower)')}</select></div>`;
    return `<div><label>${l}</label><input class="input" aria-label="${l}" data-o="${k}" data-kind="num" type="number" step="${x}" value="${plan[k]}"></div>`;
  }).join('');
  $$('#trAdvBody select[data-o]').forEach(el => { el.value = el.dataset.kind === 'res' ? String([512, 768, 1024, 1280].find(r => r >= maxRes) || 1024) : plan[el.dataset.o]; });
}
$('#trAdvBody').addEventListener('change', async () => { await saveMeta({ overrides: readOverrides() }); renderStep4(); });
function readOverrides() {
  const o = {};
  $$('#trAdvBody [data-o]').forEach(el => {
    const k = el.dataset.o, kind = el.dataset.kind;
    if (kind === 'chk') o[k] = el.checked;
    else if (kind === 'sel') o[k] = el.value;
    else if (kind === 'res') o[k] = [512, 768, 1024, 1280].filter(r => r <= +el.value);   // buckets up to the chosen size
    else if (el.value !== '') o[k] = +el.value;
  });
  return o;
}

// ==== Step 5
async function renderStep5() {
  let job = info.job && info.job.dataset === proj.name ? info.job : proj.job;
  const active = job && ['starting', 'running', 'stopping'].includes(job.status);
  if (proj.trainAgain && !active) job = null;   // "Train again": show the Start screen instead of the last run's results
  $('#trReady').hidden = !!job && job.status !== 'error';
  $('#trRun').hidden = !active;
  $('#trDone').hidden = !(job && !active && job.checkpoints?.length);
  if (!job || job.status === 'error') {
    const m = proj.meta;
    if (!plan) plan = await post('plan', { family: m.family, images: proj.images.length, strength: m.strength || 'balanced' });
    $('#trSummary').innerHTML = `<b>${esc(proj.name)}</b> · ${esc(FAM[m.family] || m.family)}${fileFam(m.family) && m.model ? ' · ' + esc(m.model) : ''}<br>
      ${proj.images.length} images · ${proj.images.filter(i => hasCaption(i)).length} captioned · trigger <b>${esc(m.trigger)}</b> · ${esc((m.strength || 'balanced').replace('_', ' '))}` +
      (job?.status === 'error' ? `<div class="mt-2 pre-wrap err" data-asset="A031">Problem: the last attempt failed: ${esc(job.error || '')}</div>` : '');
  }
  if (active) { renderRun(job); startPolling(); }
  else if (job && job.checkpoints?.length) renderDone(job);
  renderRuns(job);
}
$('#trGo').onclick = async () => {
  const m = proj.meta, dl = TRAIN_TYPES[m.family]?.dl;
  if (dl && !LS.get('trDownloadOk', {})[m.family]) {
    if (!await askConfirm(`The first ${MODEL_TYPES[m.family].label} run downloads ${dl} The trainer keeps these files, so later runs skip this.${TRAIN_TYPES[m.family].ownFile === false ? '' : ' Your image model file from ComfyUI is used as it is.'}${TRAIN_TYPES[m.family].dlNote ? ' ' + TRAIN_TYPES[m.family].dlNote : ''}`,
      { title: 'Download before the first run', ok: 'Download and start' })) return;
    LS.set('trDownloadOk', { ...LS.get('trDownloadOk', {}), [m.family]: true });
  }
  const btn = $('#trGo'); btn.disabled = true; setLabel(btn, 'Starting…');
  try {
    const job = await post('start', { dataset: proj.name, family: m.family, model: m.model, clip: m.clip, vae: m.vae,
      strength: m.strength || 'balanced', overrides: m.overrides || {}, name: proj.name });
    info.job = job; proj.job = job; proj.trainAgain = false;
    LS.set('comfyHoldsGpu', false);
    renderStep5(); refreshSide();
  } catch (e) { toastError("Training couldn't start", e, () => $('#trGo').click()); }
  finally { btn.disabled = false; setLabel(btn, 'Start training'); }
};
// New run on the same images: go to Settings first so the changes are made there, then Start.
$('#trAgain').onclick = () => { proj.trainAgain = true; goStep(4); };

// ---- Runs of this project: show an older run, free its comparison copies, or delete it
const fmtSize = b => b >= 1073741824 ? (b / 1073741824).toFixed(1) + ' GB' : Math.round(b / 1048576) + ' MB';
const runDate = id => { const m = id.match(/^(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})/); return m ? `${m[3]}/${m[2]} ${m[4]}:${m[5]}` : id; };
let runsCache = [];
async function renderRuns(shownJob) {
  const box = $('#trRuns');
  if (!proj?.name) { box.innerHTML = ''; return; }
  try { runsCache = (await post('runs', { dataset: proj.name })).runs; } catch { return; }
  if (!runsCache.length) { box.innerHTML = ''; return; }
  const total = runsCache.reduce((t, r) => t + r.size + r.staged_size, 0);
  box.innerHTML = `<h4>Runs of this project <span class="fw-normal muted">· ${fmtSize(total)} on disk</span></h4>
    <table><thead><tr><th>Started</th><th>Status</th><th>Versions</th><th>Kept</th><th>Size</th><th></th></tr></thead><tbody>
    ${runsCache.map(r => {
      const active = ['starting', 'running', 'stopping'].includes(r.status);
      return `<tr class="${shownJob?.id === r.id ? 'shown' : ''}">
        <td>${runDate(r.id)}</td>
        <td>${esc(r.status)}${r.settings?.epochs ? ` · ${r.settings.epochs} passes` : r.settings?.steps ? ` · ${r.settings.steps} steps` : ''}</td>
        <td>${r.checkpoints?.length || 0}</td>
        <td>${r.kept ? esc(r.kept) : '<span class="muted">None</span>'}</td>
        <td>${fmtSize(r.size)}${r.staged_size ? ` <span class="muted">+ ${fmtSize(r.staged_size)} copies</span>` : ''}</td>
        <td class="act">
          ${active ? '<span class="muted">training…</span>' : `
          ${shownJob?.id === r.id || !r.checkpoints?.length ? '' : `<button class="btn tiny" data-run-show="${r.id}">Show</button>`}
          ${r.staged_size ? `<button class="btn tiny" data-run-unstage="${r.id}" title="Delete the comparison copies only (Render comparison recreates them)">Free copies</button>` : ''}
          <button class="btn tiny danger" data-run-del="${r.id}" data-asset="A018">Delete run</button>`}
        </td></tr>`;
    }).join('')}</tbody></table>
    <div class="small mt-2 muted">Deleting a run removes all its versions and logs. LoRAs you already <b>kept</b> stay in your loras folder.</div>`;
}
$('#trRuns').addEventListener('click', async e => {
  const show = e.target.closest('[data-run-show]'), un = e.target.closest('[data-run-unstage]'), del = e.target.closest('[data-run-del]');
  if (show) {
    proj.job = runsCache.find(r => r.id === show.dataset.runShow); proj.trainAgain = false;
    if (info.job?.dataset === proj.name) info.job = proj.job;
    $('#trCmpGrid').dataset.job = ''; renderStep5(); $('#trDone').scrollIntoView({ behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
  } else if (un) {
    const r = runsCache.find(x => x.id === un.dataset.runUnstage);
    let msg;
    try { const { freed } = await post('unstage', { id: r.id }); msg = `Freed ${fmtSize(freed)} of comparison copies.`; } catch (err) { return toastError("Couldn't free the copies", err); }
    await renderStep5(); $('#trCmpStatus').textContent = msg;
  } else if (del) {
    const r = runsCache.find(x => x.id === del.dataset.runDel);
    if (!await askConfirm(`This permanently deletes its ${r.checkpoints?.length || 0} versions, logs and comparison copies (${fmtSize(r.size + r.staged_size)}). You won't be able to compare or continue it.\n\n` +
        (r.kept ? `Your kept LoRA "${r.kept}" is not deleted.` : 'No version of this run was kept.'),
        { title: `Delete the run from ${runDate(r.id)}?`, ok: 'Delete run', danger: true })) return;
    del.disabled = true; del.textContent = 'Deleting…';
    try {
      const { freed } = await post('delete_run', { id: r.id });
      if (proj.job?.id === r.id) proj.job = runsCache.find(x => x.id !== r.id) || null;
      if (info.job?.id === r.id) info.job = proj.job;
      $('#trCmpGrid').dataset.job = '';
      await renderStep5(); refreshSide();
      const note = `Deleted the run from ${runDate(r.id)}. Freed ${fmtSize(freed)}.`;
      $('#trDone').hidden ? toast(note, { kind: 'ok' }) : ($('#trCmpStatus').textContent = note);   // no results screen left? say it in a toast
    } catch (err) { toastError("Couldn't delete the run", err); renderStep5(); }
  }
});
$('#trStop').onclick = async () => {
  if (!await askConfirm('Versions saved so far are kept and can still be compared.', { title: 'Stop training?', ok: 'Stop training', cancel: 'Keep training', danger: true })) return;
  try { await post('stop'); } catch (e) { toastError("Couldn't stop training", e, () => $('#trStop').click()); }
};

// The end of a long training run is the biggest moment in Lumi: mark it (once) wherever you are.
let lastJob = { id: null, status: null };
function trainingMoment(j) {
  const active = ['starting', 'running', 'stopping'].includes(j.status);
  const wasActive = lastJob.id === j.id && ['starting', 'running', 'stopping'].includes(lastJob.status);
  lastJob = { id: j.id, status: j.status };
  if (active) {
    const pct = Math.round(j.progress?.pct || 0);
    setTitleNote('train', j.status === 'stopping' ? `Stopping ${j.name}…` : `${pct}% · Training ${j.name}`);
    return;
  }
  setTitleNote('train', null);
  if (!wasActive) return;
  const n = j.checkpoints?.length || 0;
  const compare = { label: 'Compare them', fn: () => { showView('train'); openProject(j.dataset); } };
  if (j.status === 'done') {
    toast(`${j.name} finished training. ${n} version${n === 1 ? ' is' : 's are'} ready to compare.`, { kind: 'ok', action: compare, timeout: 20000 });
    setAwayNote('trainDone', 'Training done');
  } else if (j.status === 'stopped') {
    toast(n ? `Training stopped. The ${n} version${n === 1 ? '' : 's'} saved so far ${n === 1 ? 'is' : 'are'} ready to compare.` : 'Training stopped before any version was saved.',
      { action: n ? compare : null });
  } else if (j.status === 'error') {
    toast(`Training ${j.name} stopped with a problem. Open the project to read the trainer output.`,
      { kind: 'error', action: { label: 'Open project', fn: () => { showView('train'); openProject(j.dataset); } } });
    setAwayNote('trainDone', 'Training stopped');
  }
}

function startPolling() {
  clearInterval(poll);
  poll = setInterval(async () => {
    try { info = await api('/api/train/info'); } catch { return; }
    const j = info.job;
    if (!j) return;
    trainingMoment(j);
    if (proj && j.dataset === proj.name) {
      proj.job = j;
      if (step === 5) { if (['starting', 'running', 'stopping'].includes(j.status)) renderRun(j); else renderStep5(); }
    }
    if (!['starting', 'running', 'stopping'].includes(j.status)) { clearInterval(poll); poll = 0; refreshSide(); }
  }, 2000);
}

function renderRun(j) {
  const p = j.progress || {};
  $('#trReady').hidden = true; $('#trRun').hidden = false; $('#trDone').hidden = true;
  $('#trRunTitle').textContent = j.status === 'stopping' ? 'Stopping…' : `Training ${j.name}…`;
  $('#trBar').style.width = (p.pct || 0) + '%';
  $('#trPhase').textContent = (p.phase || (j.status === 'starting' ? 'Starting the trainer…' : 'Working…')) +
    (p.total ? ` · step ${p.step || 0} / ${p.total}` : '') + (p.epochs ? ` · pass ${Math.min((p.epoch || 0) + 1, p.epochs)}/${p.epochs}` : '') +
    (p.loss != null ? ` · loss ${p.loss.toFixed(4)}` : '');
  $('#trEta').textContent = p.eta != null ? `about ${fmtDur(p.eta)} left` : '';
  $('#trCkpts').textContent = j.checkpoints?.length ? `${j.checkpoints.length} version${j.checkpoints.length === 1 ? '' : 's'} saved` : '';
  $('#trLog').textContent = (j.tail || []).join('\n');
  // loss chart
  const pts = p.losses || [], svg = $('#trLoss');
  if (pts.length > 1) {
    const xs = pts.map(q => q[0]), ys = pts.map(q => q[1]);
    const x0 = Math.min(...xs), x1 = Math.max(...xs) || 1, y0 = Math.min(...ys), y1 = Math.max(...ys);
    // smooth: moving average so beginners see the trend, not the noise
    const sm = ys.map((_, i) => { const w = ys.slice(Math.max(0, i - 8), i + 1); return w.reduce((a, b) => a + b, 0) / w.length; });
    const P = (x, y) => `${(600 * (x - x0) / Math.max(1, x1 - x0)).toFixed(1)},${(112 - 104 * (y - y0) / Math.max(1e-9, y1 - y0)).toFixed(1)}`;
    svg.innerHTML = `<polyline fill="none" stroke="var(--c-line)" stroke-width="1" points="${pts.map((q, i) => P(xs[i], ys[i])).join(' ')}"/>
      <polyline fill="none" stroke="var(--c-you)" stroke-width="2" points="${pts.map((q, i) => P(xs[i], sm[i])).join(' ')}"/>
      <text x="6" y="14" fill="var(--c-text-muted)" font-size="12">loss (lower = learning; it's noisy, so look at the trend)</text>`;
  } else svg.innerHTML = '<text x="6" y="16" fill="var(--c-text-muted)" font-size="12">The loss chart appears once training steps start…</text>';
}

// ---- compare & keep
// A random test prompt: plain sentences for the types marked prose, tags for the others. The trigger word comes first, then the
// class word when the card uses one (as in the captions), then a scene from the card's list (TEACH, RP, PARTS).
function randomTestPrompt() {
  const m = proj.meta, K = kindOf(m), [s, t] = K.test(m);
  const lead = K.clsInScene ? m.trigger : capPrefix(m);
  return (lead ? `${lead}, ` : '') + (TRAIN_TYPES[m.family]?.prose ? s : t);
}
$('#trCmpRandom').onclick = () => {
  const box = $('#trCmpPrompt'), before = box.value;
  box.value = randomTestPrompt(); box.dataset.for = proj.name;
  // A prompt you wrote yourself isn't lost to a stray click: offer it back.
  if (before.trim() && before !== box.dataset.prevRand)
    toast('Replaced the prompt with a random one.', { action: { label: 'Undo', fn: () => { box.value = before; box.dataset.prevRand = ''; } } });
  box.dataset.prevRand = box.value;
};

function renderDone(j) {
  $('#trReady').hidden = true; $('#trRun').hidden = true; $('#trDone').hidden = false;
  const m = proj.meta;
  if (!$('#trCmpPrompt').value || $('#trCmpPrompt').dataset.for !== proj.name) {
    $('#trCmpPrompt').value = $('#trCmpPrompt').dataset.prevRand = randomTestPrompt();
    $('#trCmpPrompt').dataset.for = proj.name;
  }
  const kept = j.kept ? `<div class="tr-plan tr-kept" role="status">Saved as <b>${esc(j.kept)}</b>. Use it from the <b>LoRAs</b> box on the Images tab (trigger: <b>${esc(m.trigger)}</b>).</div>` : '';
  $('#trCmpStatus').innerHTML = (j.status === 'stopped' ? 'Training was stopped early. You can still compare the saved versions. ' : '') + '';
  const gridKey = j.id + ':' + j.checkpoints.map(c => c.label).join(',');
  if ($('#trCmpGrid').dataset.job !== gridKey) {
    $('#trCmpGrid').dataset.job = gridKey;
    $('#trJudgeOut').hidden = true;
    $('#trCmpGrid').innerHTML = kept + j.checkpoints.map(c => cellHtml(c.label, null)).join('');
  }
  // Continue training: Qwen (ai-toolkit) resumes from its last saved version, SDXL (OneTrainer) from its backup
  const box = $('#trContinue'), sel = $('#trMoreSteps');
  box.hidden = !['aitoolkit', 'onetrainer'].includes(j.engine);
  $('#trContinueRow').hidden = !j.can_continue;
  $('#trContinueOld').hidden = !!j.can_continue;
  if (!box.hidden && j.engine === 'onetrainer' && j.can_continue) {
    const done = j.status === 'stopped' ? (j.progress?.epoch ?? j.settings?.epochs ?? 0) : (j.settings?.epochs || 0);
    const spe = Math.ceil((j.images || 20) / (j.settings?.batch_size || 2));   // steps per pass
    const def = Math.max(2, Math.min(5, Math.round(done / 3)));
    sel.setAttribute('aria-label', 'How many more passes to train');
    sel.innerHTML = [1, 2, 3, 4, 5, 6, 8, 10].map(n => `<option value="${n}" ${n === def ? 'selected' : ''}>+${n} pass${n > 1 ? 'es' : ''}</option>`).join('');
    const upd = () => {
      const n = +sel.value, steps = n * spe;
      $('#trContinueInfo').textContent = `${done + n} passes total (about ${steps} more steps) · about ${fmtDur(steps * 1.9 + 90)} to ${fmtDur(steps * 2.4 + 150)}`;
      if (j.continued?.length) $('#trContinueInfo').textContent += ` · continued ${j.continued.length}× already`;
    };
    sel.onchange = upd; upd();
  } else if (!box.hidden && j.can_continue) {
    sel.setAttribute('aria-label', 'How many more steps to train');
    const total = j.total || j.settings?.steps || 600;
    const opts = [100, 200, 300, 400, 600].filter(n => n <= Math.max(600, total));
    const def = Math.max(100, Math.round(total / 3 / 100) * 100);
    $('#trMoreSteps').innerHTML = opts.map(n => `<option value="${n}" ${n === def ? 'selected' : ''}>+${n} steps</option>`).join('');
    const upd = () => {
      const n = +$('#trMoreSteps').value;
      $('#trContinueInfo').textContent = `${total + n} steps total · about ${fmtDur(n * 2.2 + 180)} to ${fmtDur(n * 4 + 300)}`;
    };
    $('#trMoreSteps').onchange = upd; upd();
    if (j.continued?.length) $('#trContinueInfo').textContent += ` · continued ${j.continued.length}× already`;
  }
}
$('#trContinueBtn').onclick = async () => {
  const j = proj?.job; if (!j) return;
  const n = +$('#trMoreSteps').value, sd = j.engine === 'onetrainer';
  const what = sd ? `${n} more pass${n > 1 ? 'es' : ''}` : `${n} more steps`;
  if (!await askConfirm('Your existing versions are kept, so you can still compare them and keep any one.', { title: `Train ${what}?`, ok: 'Continue training' })) return;
  const btn = $('#trContinueBtn'); btn.disabled = true;
  try {
    const job = await post('continue', sd ? { id: j.id, epochs: n } : { id: j.id, steps: n });
    info.job = job; proj.job = job; proj.trainAgain = false;
    LS.set('comfyHoldsGpu', false);
    renderStep5(); refreshSide();
  } catch (e) { toastError("Training couldn't continue", e); }
  finally { btn.disabled = false; }
};
const cellHtml = (label, url, keep = true) => `<div class="cell" data-c="${esc(label)}">${url ? `<img src="${esc(url)}" alt="${esc(label)}" data-full="${esc(url)}">` : '<div class="ph">not rendered yet</div>'}
  <div class="cb"><b>${esc(label)}</b>${keep && label !== 'no LoRA' ? `<button class="btn tiny" data-keep="${esc(label)}">Keep this one</button>` : ''}</div></div>`;

let comparing = false;
$('#trCompare').onclick = async () => {
  // While rendering, the button stops: cancels the picture ComfyUI is painting and skips the rest.
  if (comparing) { if (!tooSoonToStop('compare')) { comparing = false; cancelImage(); } return; }
  const j = proj.job; if (!j) return;
  const m = proj.meta, btn = $('#trCompare'), label = btn.textContent;
  const status = $('#trCmpStatus');
  comparing = true; markStarted('compare'); setLabel(btn, 'Stop');
  let made = 0;
  try {
    status.textContent = 'Preparing versions for ComfyUI…';
    const staged = await post('stage', { id: j.id });
    proj.job = Object.assign(j, staged);
    const fam = j.family || m.family;   // what the run was trained for, even if the project was switched since
    const wf = recipeForFamily(fam), d = RECIPES[wf]?.d;
    const base = fam === 'sdxl'
      ? { wf: BUILTIN, ckpt: j.base_model || m.model, steps: 28, cfg: 6, sampler: 'dpmpp_2m', scheduler: 'karras', negative: 'lowres, bad anatomy, blurry, watermark, text' }
      : ckptFam(fam)   // Pony, NoobAI, SD 1.5, SD 3.5: that recipe's own settings and tags, and the run's prediction type
      ? { wf, ckpt: j.base_model || m.model, steps: d.steps, cfg: d.cfg, sampler: d.sampler, scheduler: d.scheduler, pred: j.prediction || 'auto', negative: 'lowres, bad anatomy, blurry, watermark, text' }
      : unetFam(fam)   // FLUX.1, Chroma, Z-Image: the trained image model with the helper files from the Images tab
      ? { wf, files: { ...recipeFilesFor(wf), unet: j.base_model || m.model }, steps: d.steps, cfg: d.cfg, sampler: d.sampler, scheduler: d.scheduler, negative: '' }
      : { wf: QWEN, unet: j.base_model || m.model || $('#qUnet').value, clip: m.clip || $('#qClip').value, vae: m.vae || $('#qVae').value, steps: 25, cfg: 1, sampler: 'euler', scheduler: 'simple', negative: '' };
    const prompt = $('#trCmpPrompt').value.trim(), strength = +$('#trCmpStrength').value, seed = +$('#trCmpSeed').value || 42;
    const grid = $('#trCmpGrid');
    grid.dataset.prompt = prompt;   // AI pick judges against the prompt these pictures were made with
    const versions = [{ label: 'no LoRA' }, ...staged.checkpoints];
    grid.innerHTML = versions.map(v => cellHtml(v.label, null)).join('');
    for (const k in judged) delete judged[k];   // old AI pick results belong to the old pictures
    $('#trJudgeOut').hidden = true;   // old AI verdict no longer matches the new images
    let i = 0;
    for (const v of versions) {
      if (!comparing) break;
      status.textContent = `Rendering ${++i}/${versions.length} (${v.label})…`;
      const cell = grid.querySelector(`[data-c="${CSS.escape(v.label)}"]`);
      cell.querySelector('.ph').innerHTML = '<div><span class="lamp working" aria-hidden="true"></span>Rendering…</div>';
      try {
        const px = RECIPES[base.wf]?.small ? 512 : 1024;   // SD 1.5 draws at 512
        const res = await generateImages({ ...base, prompt, seed, width: px, height: px, batch: 1, mode: 'create', noSave: true, unload: true,
          loras: v.comfy ? [{ name: v.comfy, strength, trigger: m.trigger }] : [] }, t => { if (!comparing) { cancelImage(); return; }   // Stop pressed before ComfyUI had the picture
            status.textContent = `Rendering ${i}/${versions.length} (${v.label}): ${t}`; });
        cell.outerHTML = cellHtml(v.label, res.images[0].url); made++;
      } catch (e) {
        cell.querySelector('.ph').innerHTML = !comparing ? 'stopped' : `<span class="pad-s err">${esc(e.message)}</span>`;
      }
    }
    if (!comparing) {
      grid.querySelectorAll('.ph').forEach(ph => { if (!ph.querySelector('.err')) ph.textContent = 'stopped'; });
      status.textContent = `Stopped after ${made} of ${versions.length}. Fix the prompt and press Render comparison again.`;
    } else status.textContent = 'Done. Click an image to enlarge it, then keep the version you prefer.';
  } catch (e) { status.innerHTML = `<span class="err" data-asset="A031">Problem: ${esc(e.message)}</span>`; }
  finally { comparing = false; setLabel(btn, label); }
};
// ---- AI pick: the vision model scores every rendered version against the training look and the test prompt.
const JUDGE_SCHEMA = {
  type: 'object',
  properties: {
    style: { type: 'integer', minimum: 1, maximum: 10 },
    prompt: { type: 'integer', minimum: 1, maximum: 10 },
    copying: { type: 'integer', minimum: 1, maximum: 10 },
    quality: { type: 'integer', minimum: 1, maximum: 10 },
    reason: { type: 'string' },
  },
  required: ['style', 'prompt', 'copying', 'quality', 'reason'],
};
async function urlToJpeg(url, maxSide = 768) {
  const img = new Image(); img.src = url; await img.decode();
  const k = Math.min(1, maxSide / Math.max(img.naturalWidth, img.naturalHeight));
  const c = document.createElement('canvas'); c.width = Math.round(img.naturalWidth * k); c.height = Math.round(img.naturalHeight * k);
  const g = c.getContext('2d'); g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height); g.drawImage(img, 0, 0, c.width, c.height);
  return c.toDataURL('image/jpeg', 0.9).split(',')[1];
}
function judgeRefs() {   // starred references if set, otherwise the best-reviewed (or first) training images
  const have = new Set(proj.images.map(i => i.file));
  const stars = (proj.meta.refs || []).filter(f => have.has(f));
  if (stars.length) return stars.slice(0, 3);
  const rv = proj.meta.review || {};
  return [...proj.images].sort((a, b) => (rv[b.file]?.score || 0) - (rv[a.file]?.score || 0)).slice(0, 2).map(i => i.file);
}
const judgeScore = r => 0.45 * r.style + 0.3 * r.prompt + 0.25 * r.quality - Math.max(0, r.copying - 6) * 0.6;
// What each kind of LoRA is meant to teach, so the AI pick doesn't mark a version down for things it was never meant
// to learn (a style LoRA's pictures happen to show someone with pink hair; that isn't part of the style).
const JUDGE_KIND = {
  style: {
    about: `This LoRA teaches an ART STYLE only: how a picture is drawn (line work, shading, colouring, rendering, finish). The references happen to show certain characters and scenes, but those are NOT part of the style. The picture you score is expected to show somebody else, with different hair, eyes, face, clothes, pose and background. That is correct, not a flaw. Never compare who or what is shown, never lower a score for it, and never mention it.`,
    refs: `STYLE SAMPLES. They only show how pictures should be drawn`,
    trigger: `only switches the style on. It isn't a name, so don't look for it in the picture.`,
    reason: `one or two short sentences about how it is drawn compared with the samples: line work, shading, colours, finish, or drawing mistakes. Leave out who or what is shown: no characters, hair, eyes, clothes, poses or backgrounds, not even to say they differ.`,
    style: `how strongly it is drawn in the references' style, comparing only the way it is drawn, never who or what is shown.`,
    copying: `how much it brings in a reference's character, hair, outfit, pose or composition that the prompt didn't ask for.`,
  },
  character: {
    about: `This LoRA teaches WHO the character is: face, hair, eyes, body and defining features. The references' clothes, poses, expressions, backgrounds and lighting are NOT what it teaches, so never lower a score because one of those differs, and never mention it.`,
    refs: `REFERENCES. They show who the character is`,
    trigger: `stands for the character in the references, so the picture must show that character.`,
    reason: `one or two short sentences about how well the face, hair, eyes and body match, or drawing mistakes. Leave out clothes, poses, backgrounds and lighting, not even to say they differ.`,
    style: `how clearly it is the same character as in the references. Clothes, pose, background and lighting don't count.`,
    copying: `how much it reuses a reference's pose, background or composition that the prompt didn't ask for. Looking like the same character is the goal, not copying.`,
  },
  object: {
    about: `This LoRA teaches one specific OBJECT: its shape, materials, colours and details. What surrounds it in the references, the viewing angle, the background and the lighting are NOT what it teaches, so never lower a score because one of those differs, and never mention it.`,
    refs: `REFERENCES. They show what the object looks like`,
    trigger: `stands for the object in the references, so the picture must show that object.`,
    reason: `one or two short sentences about how well the object's shape, materials, colours and details match, or drawing mistakes. Leave out its surroundings, the angle and the lighting, not even to say they differ.`,
    style: `how clearly it is the same object as in the references. Surroundings, angle and lighting don't count.`,
    copying: `how much it reuses a reference's surroundings, angle or composition that the prompt didn't ask for. Looking like the same object is the goal, not copying.`,
  },
};
// The kinds that teach one trait of a picture (an outfit, a pose, a kind of light): judge that trait and nothing else.
const judgeTrait = (noun, look, rest) => ({
  about: `This LoRA teaches one specific ${noun.toUpperCase()}: ${look}. In the references, ${rest} are NOT what it teaches, so never lower a score because one of those differs, and never mention it.`,
  refs: `REFERENCES. They show the ${noun}`,
  trigger: `stands for the ${noun} in the references, so the picture must show that ${noun}.`,
  reason: `one or two short sentences about how well the ${noun} matches (${look}), or drawing mistakes. Leave out ${rest}, not even to say they differ.`,
  style: `how clearly it shows the same ${noun} as the references. Differences in ${rest} don't count.`,
  copying: `how much it brings in ${rest} from a reference that the prompt didn't ask for. Showing the same ${noun} is the goal, not copying.`,
});
Object.assign(JUDGE_KIND, {
  outfit: judgeTrait('outfit', 'its cut, colours, patterns, materials and details', 'the person wearing it, their hair and face, the pose, the background and the lighting'),
  hairstyle: judgeTrait('hairstyle', 'its shape, length, texture and how it is styled', 'the person, their face, the hair colour, the clothes, the pose, the background and the lighting'),
  pose: judgeTrait('pose', 'the position of the body, arms, legs, hands and head', 'the person, their hair and face, the clothes, the background and the lighting'),
  expression: judgeTrait('facial expression', 'the eyes, eyebrows, mouth and the feeling they show', 'the person, their hair and features, the clothes, the pose, the background and the lighting'),
  place: judgeTrait('place', 'its layout, architecture, landmarks, colours and materials', 'the people or animals in it, the weather, the time of day and the viewpoint'),
  camera: judgeTrait('camera look', 'the angle, distance, lens, perspective and framing', 'the subjects, their clothes, the setting, the colours and the lighting'),
  lighting: judgeTrait('lighting look', "the light's direction, colour, shadows and contrast", 'the subjects, their clothes, the setting, the pose and the framing'),
});
/** Anatomy teaches how well a part is drawn, not one person's own, so it is judged on form and detail. */
const judgePart = p => ({
  about: `This LoRA teaches drawing ${p.noun.toUpperCase()} well: ${p.detail}. In the references, the people or characters, their clothes, the poses, the backgrounds and the lighting are NOT what it teaches, so never lower a score because one of those differs, and never mention it.`,
  refs: `REFERENCES. They show well-drawn ${p.noun}`,
  trigger: `switches on well-drawn ${p.noun}. It isn't a name, so don't look for it in the picture.`,
  reason: `one or two short sentences about how well the ${p.noun} are drawn (${p.detail}). Leave out the person, clothes, pose, background and lighting, not even to say they differ.`,
  style: `how well-formed and clearly drawn the ${p.noun} are, as in the references. If they can't be seen, score 3 or lower.`,
  copying: `how much it brings in a reference's person, clothes, pose or background that the prompt didn't ask for.`,
});
const JUDGE_ANY = {
  about: `Judge only what matters most, as given above. Anything else in the references isn't what this LoRA teaches: never lower a score because it differs, and never mention it.`,
  refs: `REFERENCES from the training set`,
  trigger: `switches the LoRA on.`,
  reason: `one or two short sentences about what matters most. Leave out anything else that differs.`,
  style: `how strongly it shows what matters most, compared with the references.`,
  copying: `how much it brings in other things from a reference that the prompt didn't ask for.`,
};
const judgeOf = m => partOf(m) ? judgePart(partOf(m)) : JUDGE_KIND[m.kind] || JUDGE_ANY;
let judging = false;
$('#trJudge').onclick = async () => {
  if (judging) { if (!tooSoonToStop('judge')) judging = false; return; }
  const cells = [...$$('#trCmpGrid .cell')].map(c => ({ el: c, label: c.dataset.c, url: c.querySelector('img')?.getAttribute('src') })).filter(c => c.url);
  if (cells.length < 2) return toast('Render the comparison first. The AI judges the rendered images.');
  const m = proj.meta, refs = judgeRefs();
  if (!refs.length) return toast('This project has no training images to compare against.', { kind: 'warn' });
  const focus = (m.focus || focusOf(m) || 'the overall look').trim();
  // The prompt the rendered pictures were made with, even if the box has been edited since.
  const testPrompt = $('#trCmpGrid').dataset.prompt || $('#trCmpPrompt').value.trim();
  const edited = testPrompt !== $('#trCmpPrompt').value.trim();
  const model = $('#rvModel').value || pickVisionModel(LS.get('capModel', ''));
  const kind = judgeOf(m);
  const sys = `You judge test images from different training versions of a LoRA (an add-on that teaches an image model ${teachLine(m)}).
The first ${refs.length} image(s) are ${kind.refs}. What matters most: ${focus}.
${kind.about} The one exception is anything named in "what matters most".
The LAST image is a TEST render made with this prompt: "${testPrompt}"
${m.trigger ? `In that prompt, "${m.trigger}" ${kind.trigger}\n` : ''}Score the TEST image honestly on a 1-10 scale (use the whole scale, 5 = average):
- style: ${kind.style}
- prompt: how well it shows what the prompt asks for (subject, scene, details). A LoRA that just reproduces its training images scores low here.
- copying: ${kind.copying} 1 = not at all, 10 = near copy.
- quality: technical quality — anatomy, hands, artifacts, noise, broken or melted details.
- reason: ${kind.reason}
Reply with JSON only.`;
  judging = true; markStarted('judge'); setLabel($('#trJudge'), 'Stop');
  // Progress goes on the status line above the pictures and the verdict below them, so the pictures never move.
  const out = $('#trJudgeOut'), status = $('#trCmpStatus'); out.hidden = true; out.textContent = '';
  // Every card gets its note's room now; the notes then fill in place instead of growing the cards one by one.
  for (const c of cells) { c.el.querySelector('.ai')?.remove(); c.el.insertAdjacentHTML('beforeend', '<div class="ai wait">Waiting for the AI check</div>'); }
  const results = [];
  for (const k in judged) delete judged[k];
  try {
    status.textContent = 'Preparing reference images…';
    const refB64 = await Promise.all(refs.map(f => imageForModel(f, 768)));
    for (const [i, c] of cells.entries()) {
      if (!judging) break;
      c.el.classList.add('busy');
      status.textContent = `Judging ${i + 1} of ${cells.length} (${c.label})…${i === 0 ? ' The first one loads the model.' : ''}`;
      try {
        const raw = await ollamaOnce(model, [
          { role: 'system', content: sys },
          { role: 'user', content: `Score only the last image (${c.label}). ${kind.about} The prompt score still checks everything the prompt asks for.`, images: [...refB64, await urlToJpeg(c.url)] },
        ], { temperature: 0.1, maxTokens: 600, format: JUDGE_SCHEMA });
        const r = JSON.parse(splitThink(raw).rest);
        const k = v => Math.max(1, Math.min(10, Math.round(+v || 5)));
        const res = { label: c.label, style: k(r.style), prompt: k(r.prompt), copying: k(r.copying), quality: k(r.quality), reason: String(r.reason || '').trim() };
        res.score = judgeScore(res);
        results.push(res);
        c.el.querySelector('.ai')?.remove();
        judged[c.label] = res;
        c.el.insertAdjacentHTML('beforeend', `<div class="ai" data-note="${esc(judgeNote(res))}"><b>AI ${res.score.toFixed(1)}</b> · style ${res.style} · prompt ${res.prompt} · copying ${res.copying} · quality ${res.quality}<br><span class="ai-reason">${esc(res.reason)}</span></div>`);
      } catch (e) {
        if (NO_VISION.test(e.message)) throw new Error(e.message + '. Choose a model with vision (AI review model, Images step).');
        c.el.querySelector('.ai')?.remove();
        c.el.insertAdjacentHTML('beforeend', `<div class="ai err">couldn't judge: ${esc(e.message)}</div>`);
      } finally { c.el.classList.remove('busy'); }
    }
    // ---- pick: best score among LoRA versions; on a near-tie prefer the earlier (less overfit) version
    const base = results.find(r => r.label === 'no LoRA');
    const vers = results.filter(r => r.label !== 'no LoRA');
    if (!vers.length) { status.textContent = 'No version could be judged. Check that your vision model is running in Ollama, then try again.'; return; }
    // Among versions within 0.25 of the top score: the stronger style wins, then the less copying one,
    // then the earlier one (later versions overfit more).
    const top = Math.max(...vers.map(r => r.score));
    const best = vers.filter(r => r.score >= top - 0.25)
      .sort((a, b) => (b.style - a.style) || (a.copying - b.copying) || 0)[0];
    $$('#trCmpGrid .cell').forEach(c => c.classList.toggle('best', c.dataset.c === best.label));
    if (judged[best.label]) judged[best.label].best = true;
    const copyStart = vers.find(r => r.copying >= 7);
    const weak = base && best.style - base.style < 2;
    status.innerHTML = `AI pick: <b>${esc(best.label)}</b>. The reason is shown below the pictures.`;
    out.innerHTML = `<b data-asset="A033">AI pick: ${esc(best.label)}</b>. Style ${best.style}/10, follows the prompt ${best.prompt}/10, copying ${best.copying}/10, quality ${best.quality}/10. ${esc(best.reason)}` +
      (base ? `<br>Without the LoRA the style scores ${base.style}/10${weak ? '. <span class="t-wait">The LoRA has little effect. Try a later version, a higher strength, or train stronger.</span>' : ''}.` : '') +
      (copyStart ? `<br><span class="t-wait">From ${esc(copyStart.label)} on, versions start copying your training images (copying ${copyStart.copying}/10).</span>` : '') +
      `<br><span class="small muted">Judged against ${refs.length} ${(proj.meta.refs || []).length ? 'starred reference' : 'training'} image${refs.length > 1 ? 's' : ''} on “${esc(focus)}”${edited ? `, using the prompt these pictures were rendered with (“${esc(testPrompt)}”), not the edited one in the box. Render again to test the new prompt` : ''}. This is the model's opinion, so look at the images before keeping one.</span>`;
  } catch (e) {
    status.innerHTML = `<span class="err" data-asset="A031">Problem: ${esc(e.message)}</span>`;
  } finally {
    judging = false; setLabel($('#trJudge'), 'Choose with AI');
    $$('#trCmpGrid .ai.wait').forEach(n => n.textContent = 'Not checked');   // stopped early or failed
    out.hidden = !out.textContent.trim();
  }
};

$('#trCmpGrid').addEventListener('click', async e => {
  const img = e.target.closest('img[data-full]'); if (img) { const c = img.closest('[data-c]').dataset.c; return openLightbox(img.dataset.full, c, undefined, judgePanel(c)); }
  const k = e.target.closest('[data-keep]'); if (!k) return;
  const name = await askText('Name your LoRA', proj.name, { ok: 'Keep this one',
    message: `Saved to your loras folder as a .safetensors file (version: ${k.dataset.keep}).`,
    validate: v => !/^[A-Za-z0-9_.-]{1,68}$/.test(v) ? 'Use only letters, numbers, dots, - and _ (no spaces).' : '' });
  if (!name) return;
  try {
    const entry = await post('keep', { id: proj.job.id, label: k.dataset.keep, name });
    studioLoras[entry.file] = entry;
    proj.job.kept = entry.file;
    $('#trCmpStatus').innerHTML = `<span class="t-done">Saved as <b>${esc(entry.file)}</b>. It's now in the LoRAs box on the Images tab. The trigger word <b>${esc(entry.trigger)}</b> is added to prompts automatically.</span>`;
    loadLoraList(); await refreshSide();
    toast(`${entry.file.replace(/\.safetensors$/, '')} is saved. It's in the LoRAs box on the Images tab.`, { kind: 'ok', timeout: 12000,
      action: { label: 'Use on Images tab', fn: () => $('#trLoras').querySelector(`[data-l="${CSS.escape(entry.file)}"]`)?.click() } });
  } catch (err) { toastError("Couldn't save the LoRA", err); }
});

// ==== Init
document.querySelector('[data-view=train]').addEventListener('click', () => refreshSide());
// Background tabs slow timers down a lot, so catch up as soon as the tab is visible again.
document.addEventListener('visibilitychange', async () => {
  if (document.hidden || !proj || step !== 5) return;
  try { info = await api('/api/train/info'); } catch { return; }
  if (info.job?.dataset === proj.name) proj.job = info.job;
  renderStep5(); refreshSide();
});
refreshSide();
})();
