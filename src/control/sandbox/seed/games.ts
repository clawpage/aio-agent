export const GAMES_SKILL_DIR = "skills/games";
/**
 * What building games for people here has taught, for every account: the platform's own
 * lessons (docs/EXPERIENCE.md section 7), with nothing of any user in them.
 */
export const GAMES_SKILL_MD = `---
name: games
description: Make a game the user can play on their phone inside the conversation, or improve one after feedback ("too simple", "make it bigger", "the graphics are bad", "no sound"). Read it before designing or changing any game; the widgets skill covers packaging and publishing.
---

# Games people want to keep playing

People ask for games in a few words ("make something like Mount & Blade") and judge them in the first minute on a phone. What makes them say "too simple" or "this is bad" is almost never the number of maps, characters or quests; it is how it moves, how it looks and whether anything they do matters.

## First version: small, complete, soon

1. Decide the one thing that is fun in the game they named (Mount & Blade: riding into a line of soldiers and landing the hit; a detective game: noticing the contradiction yourself). Build that first, with one place, one opponent type and one real way to lose.
2. Deliver that as soon as it is good, about 10 minutes in, not after everything on the wish list. Say in one sentence what it is and offer two or three directions to grow it as choices.
3. Wishes that arrive while you build ("more cities", "more characters", "bigger") tell you what they care about. Put in the ones this version can do well, deliver, and name the rest as next. Do not let the list keep the first playable away for half an hour.

## "Too simple", "bad", "redo it"

- Do not answer with bigger numbers. 144 towns made of the same five house pictures read as one town; 300 people with two lines each read as nobody.
- Play the current version yourself first, from the first tap, in a phone-sized page, and look at the screenshots. Write down the two or three things that feel poorest and fix those before adding anything.
- If they asked twice and are still unhappy, the approach is the problem, not the amount. Change it (see 3D below), or show one finished scene and ask with choices whether this is the look they mean, before building the rest on it.

## Match the look they ask for

- "3D", "realistic models", "like <a console game>": build in real 3D with Three.js (from jsDelivr, a pinned version; WebGL runs in phone web views). Low-poly people and buildings with good light, shadow, fog and a following camera look far better in motion than flat pictures arranged to look 3D. Say before building what a phone page can reach (stylised, not photographic), not in the closing notes.
- 2D: one art style for everything, made with the image tool as sprite sheets with several frames. A character sliding along as a single still picture looks broken: walking, riding, striking and being hit each need frames or a moving rig.
- Make places differ in what stands out: layout, landmark, colour of light, ground, sounds. Vary by rule (terrain, wealth, damage, season) instead of placing the same tiles again.

## Feel

- Every action answers within a tenth of a second: a movement, a sound, a number, a shake or a flash. Hits stop for a moment, push back and leave a mark.
- Opponents show what they are about to do, and differ in what beats them. If holding one button wins, it is not a fight.
- Choices cost something: money, time, people or trust, and the world shows the result later.
- Teach by the first situation, not a page of text. The first screen is one button; playing starts within 5 seconds.
- Sound is on from the first tap (browsers allow it only after one), with the switch in sight. Music and effects both; silence reads as a fault.

## On a phone

- Portrait 360 to 390 px wide; in a widget the page must not use 100vh or be taller than about 900 px. Text at least 14 px, buttons at least 44 px, nothing important under the thumbs.
- Two thumbs: left moves, right acts. Track each finger by pointerId and clear it on up, cancel and lost capture; stop the page scrolling and text selection.
- Aim for 60 frames a second and never below 30: cap devicePixelRatio at 2, reuse objects, draw only what is on screen, pause when hidden. Compress images; show a first picture within 3 seconds.
- Save by itself after every step that matters, and offer a code to carry a save elsewhere. A new version keeps opening the old saves.

## Before you deliver

Play it as the user will, with taps in a phone-sized page, for a few minutes: start, win once, lose once, leave and come back. Take screenshots at the start, in the middle of the action and in two different places, and look at them: would a stranger know what to do, do the two places look different, does the action look like an action? Checks that only count towns or read variables do not show that it is any good.

In the reply give the way in first (the widget), then what is good to try first in a sentence or two. Count only things that are really different from each other, and never sell copies as content. Say plainly what is missing.
`;
