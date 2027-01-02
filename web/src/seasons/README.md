# Seasons

A season is a start date, a length and one short card per day, shown on the day board. It
changes no rules: the same tasks, the same day boundaries, the same log. Someone who skips
every card loses nothing.

One JSON file per season, named after its `id`. Each day has:

| Field | What it is | Limit |
|---|---|---|
| `day`, `date` | 1 to 75, and the calendar date | consecutive |
| `label` | the day's name on the church calendar | must match the calendar |
| `title` | a few words | 2 to 5 words |
| `verse`, `ref` | one passage, word for word, and where it is from | 35 words, no verse used twice |
| `thought` | one to three plain sentences | 45 words |
| `do` | one optional small act | 14 words |

`intro` is shown before joining; `about` and `sources` say what this is and where it came from.

Dates follow the Western calendar. Orthodox Lent and Easter usually fall on other dates (Easter
is May 2 in 2027), and `about` says so.

## How the file is checked

```
node web/src/seasons/check.mjs
```

No dependencies. It checks the structure, 75 consecutive dates, word limits, repeated verses or
text, quotation marks, and that the labels match a church calendar it works out from the date of
Easter. It also insists that Ash Wednesday and Good Friday say that whoever shouldn't fast
shouldn't, and to keep drinking water.

It does **not** check quotations, because the Bible text is not kept in this repository. For
`lent-2027` that was done separately: a script compared every `verse` with the World English
Bible (public domain; npm package `world-english-bible` 1.0.1) and all 75 matched exactly, apart
from words left out at an ellipsis (…). If you change a `verse` or `ref`, check it again against
that text. Other printings of the World English Bible differ in a word here and there.

The quotations also avoid the divine name as that translation prints it, since many Jewish and
Christian readers prefer not to say it. Where a passage includes it, that part is left out with
an ellipsis.

## What the trusted reader is asked to check

The draft was written by an AI model, so it needs a person who knows the season. A script can say
a quotation is exact. It can't say it is fair. Please read all 75 cards and ask:

1. **Is the passage used fairly?** Look it up. Does the thought say something the passage
   doesn't, and does an ellipsis hide something that matters?
2. **Would anyone be shut out?** Catholic, Orthodox and Protestant readers should all be at home,
   and nothing should be unkind to another faith. Take most care with days 19, 34 and 40 to 47.
3. **Is it kind?** No shaming, no promises about health or weight, no suggestion that anyone earns
   God's love by finishing a list.
4. **Is it safe?** Nothing that pushes anyone to fast, on days 1, 3, 36 and 45 above all. Day 10
   mentions Elijah asking to die, and day 21 mentions being hurt by someone.
5. **Does it ring true?** Mark anything that sounds like a greeting card.

Notes like "day 34: too sharp" are enough.

## How to approve

1. Make the reader's changes and run the check above.
2. Change `"status": "draft"` to `"status": "approved"` in the season file.
3. Run the check again and commit both changes together, saying who read it, if they are happy to
   be named in a public repository.

Drafts are never offered on drome.day. If the words change after approval, set the status back to
`draft` until the reader has seen them.
