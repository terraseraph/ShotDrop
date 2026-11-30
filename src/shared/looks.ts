// Built-in looks for the Edit gallery. A look is the creative part of a recipe: applying one keeps the photo's own
// exposure and retouching, and its temp/tint are a colour shift on top of the photo's white balance correction (see
// withLook in grade.ts). Tuned on warm, intimate indoor portraits.
import type { HslBand, Recipe } from './grade'

export interface Look { id: string; name: string; description: string; recipe: Recipe; group: LookGroup }
export type LookGroup = 'boudoir' | 'portrait' | 'pinup' | 'fantasy' | 'cinema' | 'mood' | 'colour' | 'bold' | 'vintage' | 'soft' | 'mono'

/** The Looks tab's sections, in order. */
export const LOOK_GROUPS: { id: LookGroup; title: string; note?: string }[] = [
  { id: 'boudoir', title: 'Boudoir', note: 'complete presets: light, tone, skin, mood' },
  { id: 'portrait', title: 'Portrait' },
  { id: 'pinup', title: 'Pin-up & glamour' },
  { id: 'fantasy', title: 'Fantasy' },
  { id: 'cinema', title: 'Cinematic' },
  { id: 'mood', title: 'Light & mood', note: 'tone, contrast, tonal focus' },
  { id: 'colour', title: 'Colourful' },
  { id: 'bold', title: 'Bold & stylised', note: 'neon, cyberpunk, false colour' },
  { id: 'vintage', title: 'Vintage' },
  { id: 'soft', title: 'Soft & film' },
  { id: 'mono', title: 'Black & white' }
]

export const LOOKS: Look[] = [
  { id: 'natural', group: 'soft', name: 'Natural', description: 'Just your corrections, no style', recipe: {} },

  // ---- boudoir: complete presets. Each sets light and tone (curve, highlights, shadows), skin colour (orange / red
  // bands), split toning, softness or glow, vignette and, where it suits, Tonal focus, the way a full Lightroom
  // preset does. Temp / tint are shifts on top of the photo's own white balance; exposure stays the photo's.
  {
    id: 'boudoir-classic',
    group: 'boudoir',
    name: 'Classic Boudoir',
    description: 'Warm, soft, matte, flattering skin',
    recipe: {
      temp: 8, tint: 4, contrast: -10, highlights: -35, shadows: 20, whites: -10, blacks: 12, clarity: -15, vibrance: 10, saturation: -5, glow: 10,
      hsl: { orange: { s: -10, l: 8 }, red: { s: -10, l: 5 }, yellow: { s: -20 } },
      grade: { shadows: { hue: 30, sat: 8 }, highlights: { hue: 40, sat: 10 } },
      curve: [[0, 0.06], [0.25, 0.26], [0.75, 0.78], [1, 0.97]],
      vignette: { amount: -20, midpoint: 50, feather: 65 }
    }
  },
  {
    id: 'boudoir-moody',
    group: 'boudoir',
    name: 'Moody Boudoir',
    description: 'Deep shadows, warm skin, quiet colour',
    recipe: {
      temp: 6, contrast: 15, highlights: -30, shadows: -25, whites: -5, blacks: -15, clarity: 5, vibrance: 5, saturation: -15,
      hsl: { orange: { s: -5, l: 5 }, blue: { s: -40 }, green: { s: -50 }, aqua: { s: -40 } },
      grade: { shadows: { hue: 220, sat: 10 }, highlights: { hue: 35, sat: 15 } },
      curve: [[0, 0.03], [0.3, 0.25], [0.7, 0.74], [1, 0.98]],
      focus: { range: 'highlights', darken: 30, desat: 25 },
      vignette: { amount: -35, midpoint: 45, feather: 60 }
    }
  },
  {
    id: 'boudoir-airy',
    group: 'boudoir',
    name: 'Airy Bridal',
    description: 'Light, clean, creamy and soft',
    recipe: {
      temp: 3, contrast: -20, highlights: -20, shadows: 35, whites: 20, blacks: 25, clarity: -20, vibrance: 5, saturation: -10, glow: 15,
      hsl: { orange: { s: -12, l: 10 }, red: { s: -10, l: 6 }, green: { s: -30 } },
      grade: { highlights: { hue: 45, sat: 6 } },
      curve: [[0, 0.1], [0.5, 0.56], [1, 1]]
    }
  },
  {
    id: 'boudoir-golden',
    group: 'boudoir',
    name: 'Golden Skin',
    description: 'Sun-warm glow on the skin',
    recipe: {
      temp: 15, tint: 4, contrast: 5, highlights: -20, shadows: 10, clarity: -10, vibrance: 15, glow: 20,
      hsl: { orange: { s: 10, l: 6 }, red: { h: 5 }, yellow: { s: -15 } },
      grade: { shadows: { hue: 25, sat: 10 }, highlights: { hue: 40, sat: 20 } },
      vignette: { amount: -15, midpoint: 50, feather: 65 }
    }
  },
  {
    id: 'boudoir-film',
    group: 'boudoir',
    name: 'Film Boudoir',
    description: 'Portra-like: soft greens, honey skin',
    recipe: {
      temp: 6, contrast: -5, highlights: -25, shadows: 15, blacks: 15, saturation: -10, vibrance: 8, sharpen: 10,
      hsl: { orange: { h: 4, s: -8, l: 6 }, green: { h: -10, s: -30 }, blue: { h: -8, s: -20 } },
      grade: { shadows: { hue: 200, sat: 8 }, highlights: { hue: 40, sat: 12 } },
      curve: [[0, 0.07], [0.5, 0.52], [1, 0.96]],
      vignette: { amount: -15, midpoint: 50, feather: 70 }
    }
  },
  {
    id: 'boudoir-noir',
    group: 'boudoir',
    name: 'Noir Boudoir',
    description: 'Dramatic black and white',
    recipe: {
      saturation: -100, contrast: 30, highlights: -20, shadows: -20, whites: 15, blacks: -25, clarity: 15, glow: 10,
      grade: { highlights: { hue: 35, sat: 6 } },
      curve: [[0, 0], [0.25, 0.18], [0.75, 0.82], [1, 1]],
      vignette: { amount: -40, midpoint: 40, feather: 60 }
    }
  },
  {
    id: 'boudoir-rose',
    group: 'boudoir',
    name: 'Rose Silk',
    description: 'Blush tones, silky skin, soft glow',
    recipe: {
      temp: 4, tint: 14, contrast: -8, highlights: -25, shadows: 15, clarity: -18, vibrance: 10, glow: 18,
      hsl: { red: { s: -5, l: 6 }, magenta: { s: 10 }, orange: { l: 8 } },
      grade: { midtones: { hue: 340, sat: 10 }, highlights: { hue: 20, sat: 12 } },
      curve: [[0, 0.06], [0.5, 0.53], [1, 0.97]]
    }
  },
  {
    id: 'boudoir-candle',
    group: 'boudoir',
    name: 'Candlelight',
    description: 'Warm pools of light, dark surroundings',
    recipe: {
      temp: 30, tint: 6, contrast: 18, highlights: -30, shadows: -20, blacks: -20, clarity: -5, vibrance: 10, saturation: -5, glow: 25,
      hsl: { orange: { s: 8 }, blue: { s: -60 }, green: { s: -60 }, aqua: { s: -50 } },
      grade: { shadows: { hue: 25, sat: 18 }, highlights: { hue: 35, sat: 25 } },
      focus: { range: 'highlights', darken: 45, desat: 30 },
      vignette: { amount: -40, midpoint: 40, feather: 60 }
    }
  },
  {
    id: 'boudoir-velvet',
    group: 'boudoir',
    name: 'Velvet Shadows',
    description: 'Rich reds, plum shadows, low key',
    recipe: {
      contrast: 22, highlights: -25, shadows: -30, blacks: -30, clarity: 8, saturation: -8,
      hsl: { red: { s: 10, l: -5 }, magenta: { s: 10, l: -5 }, orange: { l: 6 } },
      grade: { shadows: { hue: 320, sat: 15 }, highlights: { hue: 30, sat: 10 } },
      focus: { range: 'highlights', darken: 50, desat: 40 },
      vignette: { amount: -35, midpoint: 45, feather: 60 }
    }
  },
  {
    id: 'boudoir-clean',
    group: 'boudoir',
    name: 'Clean Skin Pop',
    description: 'Crisp, bright, true-to-life colour',
    recipe: {
      contrast: 10, highlights: -15, shadows: 10, whites: 8, blacks: -5, clarity: 5, vibrance: 15, sharpen: 15,
      hsl: { orange: { s: -6, l: 8 }, red: { s: -6 } },
      vignette: { amount: -10, midpoint: 55, feather: 70 }
    }
  },

  // ---- colourful
  {
    id: 'vivid',
    group: 'colour',
    name: 'Vivid',
    description: 'Punchy, rich colour',
    recipe: { contrast: 15, vibrance: 35, saturation: 10, clarity: 10, shadows: 10, hsl: { orange: { s: -5 }, blue: { s: 15 }, red: { s: 10 } } }
  },
  {
    id: 'sunset-pop',
    group: 'colour',
    name: 'Sunset Pop',
    description: 'Hot orange and magenta glow',
    recipe: {
      temp: 25, tint: 12, contrast: 12, vibrance: 30, saturation: 8,
      hsl: { orange: { s: 15 }, red: { s: 10, h: 8 }, magenta: { s: 20 } },
      grade: { shadows: { hue: 300, sat: 14 }, highlights: { hue: 35, sat: 30 } },
      vignette: { amount: -15, midpoint: 50, feather: 60 }
    }
  },
  {
    id: 'rose',
    group: 'colour',
    name: 'Rosé',
    description: 'Pink-gold, romantic warmth',
    recipe: {
      temp: 12, tint: 22, vibrance: 20, contrast: -5, clarity: -10,
      hsl: { red: { l: 8, s: 10 }, orange: { l: 6 }, magenta: { s: 15 } },
      grade: { midtones: { hue: 340, sat: 14 }, highlights: { hue: 25, sat: 18 } }
    }
  },
  {
    id: 'velvet',
    group: 'colour',
    name: 'Velvet',
    description: 'Deep reds, rich shadows',
    recipe: {
      temp: 10, contrast: 25, highlights: -20, blacks: -12, vibrance: 15, saturation: 12,
      hsl: { red: { s: 30, l: -10 }, orange: { s: 5 }, magenta: { s: 15, h: -10 } },
      grade: { shadows: { hue: 350, sat: 22 }, highlights: { hue: 30, sat: 12 } },
      vignette: { amount: -30, midpoint: 45, feather: 60 }
    }
  },
  {
    id: 'neon-night',
    group: 'colour',
    name: 'Neon Night',
    description: 'Magenta and electric teal',
    recipe: {
      temp: -15, tint: 20, contrast: 25, vibrance: 40, saturation: 15, clarity: 10,
      hsl: { magenta: { s: 35 }, purple: { s: 30 }, aqua: { s: 30 }, blue: { s: 25 } },
      grade: { shadows: { hue: 190, sat: 28 }, highlights: { hue: 315, sat: 25 } },
      vignette: { amount: -25, midpoint: 45, feather: 55 }
    }
  },
  {
    id: 'golden-hour',
    group: 'colour',
    name: 'Golden Hour',
    description: 'Late-sun amber light',
    recipe: { temp: 25, tint: 5, contrast: 5, vibrance: 18, vignette: { amount: -15, midpoint: 50, feather: 60 }, grade: { shadows: { hue: 25, sat: 10 }, midtones: { hue: 35, sat: 16 }, highlights: { hue: 42, sat: 30 } } }
  },
  {
    id: 'cinematic',
    group: 'colour',
    name: 'Teal & Orange',
    description: 'Blockbuster skin and shadows',
    recipe: {
      contrast: 18, vibrance: 15, vignette: { amount: -20, midpoint: 50, feather: 50 },
      hsl: { orange: { s: 15 }, blue: { h: -15, s: 10 }, aqua: { s: 15 } },
      grade: { shadows: { hue: 195, sat: 30 }, highlights: { hue: 32, sat: 25 } }
    }
  },
  {
    id: 'lavender',
    group: 'colour',
    name: 'Lavender Haze',
    description: 'Dreamy violet pastel',
    recipe: {
      temp: -10, tint: 25, contrast: -15, blacks: 20, vibrance: 15, clarity: -20,
      hsl: { purple: { s: 25 }, magenta: { s: 15 }, blue: { h: 15, s: 10 } },
      grade: { shadows: { hue: 270, sat: 20 }, highlights: { hue: 320, sat: 12 } }
    }
  },
  {
    id: 'tropical',
    group: 'colour',
    name: 'Tropical',
    description: 'Lush greens and warm skin',
    recipe: { temp: 10, contrast: 12, vibrance: 35, hsl: { green: { s: 30, h: 10 }, aqua: { s: 25 }, yellow: { s: 15 }, orange: { s: 5 } }, grade: { highlights: { hue: 50, sat: 14 } } }
  },
  {
    id: 'candy',
    group: 'colour',
    name: 'Candy',
    description: 'Bright, sweet and saturated',
    recipe: { tint: 10, contrast: 8, shadows: 20, whites: 12, vibrance: 40, saturation: 10, hsl: { red: { s: 15 }, magenta: { s: 25 }, blue: { s: 20 } }, grade: { highlights: { hue: 330, sat: 10 } } }
  },
  {
    id: 'ember',
    group: 'colour',
    name: 'Ember',
    description: 'Candlelit, fiery and close',
    recipe: {
      temp: 35, tint: 8, contrast: 20, highlights: -25, shadows: -5, vibrance: 15,
      hsl: { orange: { s: 15 }, red: { s: 10 } },
      grade: { shadows: { hue: 15, sat: 25 }, highlights: { hue: 38, sat: 25 } },
      vignette: { amount: -40, midpoint: 40, feather: 60 }
    }
  },
  {
    id: 'cool-blue',
    group: 'colour',
    name: 'Blue Hour',
    description: 'Cool, quiet and moody blue',
    recipe: { temp: -30, tint: 5, contrast: 10, highlights: -15, vibrance: 10, grade: { shadows: { hue: 215, sat: 22 }, highlights: { hue: 200, sat: 8 } }, vignette: { amount: -20, midpoint: 50, feather: 60 } }
  },

  // ---- bold & stylised: big colour moves, hue swaps, glow. Meant to be dialled back with Strength.
  {
    id: 'cyberpunk',
    group: 'bold',
    name: 'Cyberpunk',
    description: 'Neon magenta and cyan, everything else pulled back',
    recipe: {
      temp: -18, tint: 28, contrast: 30, blacks: -25, highlights: -20, shadows: -5, vibrance: 40, clarity: 20, glow: 40,
      // Oversaturate the neon bands, pull yellows and greens toward teal and grey, keep skin from going orange.
      hsl: {
        aqua: { s: 60 }, blue: { h: -30, s: 55 }, purple: { h: 40, s: 50 }, magenta: { s: 60 }, red: { h: -20, s: 25 },
        yellow: { h: -60, s: -50 }, green: { h: 80, s: -30 }, orange: { h: -15, s: -10, l: 5 }
      },
      grade: { shadows: { hue: 190, sat: 55 }, midtones: { hue: 300, sat: 12 }, highlights: { hue: 315, sat: 40 } },
      curve: [[0, 0.03], [0.25, 0.18], [0.75, 0.84], [1, 1]],
      vignette: { amount: -30, midpoint: 45, feather: 60 }
    }
  },
  {
    id: 'neon-noir',
    group: 'bold',
    name: 'Neon Noir',
    description: 'Inky blacks, electric pink and blue',
    recipe: {
      temp: -25, tint: 18, contrast: 35, blacks: -30, shadows: -20, highlights: -10, vibrance: 40, glow: 45, clarity: 10,
      hsl: { red: { h: -30, s: 40 }, blue: { s: 55 }, purple: { s: 50 }, magenta: { s: 55 }, aqua: { s: 30 }, yellow: { s: -60 }, green: { s: -70 }, orange: { s: -15 } },
      grade: { shadows: { hue: 230, sat: 55 }, highlights: { hue: 325, sat: 40 }, balance: -15 },
      focus: { range: 'highlights', darken: 40, desat: 20 },
      vignette: { amount: -45, midpoint: 40, feather: 55 }
    }
  },
  {
    id: 'vaporwave',
    group: 'bold',
    name: 'Vaporwave',
    description: 'Pastel pink, lilac and aqua haze',
    recipe: {
      temp: -8, tint: 30, contrast: -15, blacks: 25, whites: -10, vibrance: 25, clarity: -15, glow: 30,
      hsl: { orange: { h: -40, s: -10, l: 8 }, yellow: { h: -50 }, green: { h: 90 }, blue: { h: 40, s: 15 }, aqua: { s: 25, l: 10 } },
      grade: { shadows: { hue: 265, sat: 35 }, midtones: { hue: 310, sat: 15 }, highlights: { hue: 185, sat: 25 } },
      curve: [[0, 0.12], [0.5, 0.55], [1, 0.95]]
    }
  },
  {
    id: 'synthwave',
    group: 'bold',
    name: 'Synthwave',
    description: '80s purple dusk and hot orange',
    recipe: {
      temp: 10, tint: 32, contrast: 20, blacks: -10, vibrance: 40, saturation: 10, glow: 40,
      hsl: { red: { h: -25, s: 20 }, orange: { s: 20 }, yellow: { h: -40, s: 10 }, blue: { h: 50, s: 30 }, purple: { s: 35 } },
      grade: { shadows: { hue: 270, sat: 50 }, midtones: { hue: 320, sat: 10 }, highlights: { hue: 28, sat: 45 } },
      vignette: { amount: -30, midpoint: 45, feather: 60 }
    }
  },
  {
    id: 'blade-amber',
    group: 'bold',
    name: 'Dystopia Amber',
    description: 'Smoky orange haze, teal shadows',
    recipe: {
      temp: 40, tint: 5, contrast: 15, blacks: 15, highlights: -25, saturation: -10, vibrance: 20, clarity: -10, glow: 30,
      hsl: { yellow: { h: -30, s: 15 }, green: { h: -50, s: -30 }, blue: { s: -40 } },
      grade: { shadows: { hue: 190, sat: 30 }, highlights: { hue: 32, sat: 50 } },
      curve: [[0, 0.08], [0.5, 0.5], [1, 0.94]]
    }
  },
  {
    id: 'matrix',
    group: 'bold',
    name: 'Code Green',
    description: 'Sickly digital green, crushed blacks',
    recipe: {
      temp: -10, tint: -35, contrast: 30, blacks: -20, saturation: -25, clarity: 20,
      hsl: { yellow: { h: 40, s: 20 }, orange: { s: -30 }, blue: { h: -40, s: -40 } },
      grade: { shadows: { hue: 150, sat: 40 }, midtones: { hue: 120, sat: 25 }, highlights: { hue: 90, sat: 20 } },
      vignette: { amount: -35, midpoint: 45, feather: 55 }
    }
  },
  {
    id: 'infrared',
    group: 'bold',
    name: 'Infrared',
    description: 'False colour: pink foliage, glowing skin',
    recipe: {
      tint: 20, contrast: 15, vibrance: 30, glow: 25,
      hsl: { green: { h: -100, s: 40, l: 20 }, yellow: { h: -80, s: 30 }, aqua: { h: -60 }, blue: { h: -20, s: 30, l: -20 }, red: { l: 10 } },
      grade: { highlights: { hue: 340, sat: 20 } }
    }
  },
  {
    id: 'acid',
    group: 'bold',
    name: 'Acid Pop',
    description: 'Every colour turned up and twisted',
    recipe: {
      contrast: 25, vibrance: 60, saturation: 30, clarity: 20,
      hsl: { red: { h: 30, s: 30 }, orange: { h: -30 }, yellow: { h: -40, s: 40 }, green: { h: 60, s: 40 }, aqua: { h: 40, s: 40 }, blue: { h: 40, s: 40 }, purple: { h: 40, s: 40 }, magenta: { s: 40 } },
      grade: { shadows: { hue: 260, sat: 25 }, highlights: { hue: 60, sat: 20 } }
    }
  },
  {
    id: 'duotone-pink',
    group: 'bold',
    name: 'Duotone',
    description: 'Navy and hot pink, two colours only',
    recipe: {
      saturation: -100, contrast: 25, blacks: -10,
      grade: { shadows: { hue: 235, sat: 70 }, midtones: { hue: 300, sat: 20 }, highlights: { hue: 330, sat: 60 } }
    }
  },
  {
    id: 'red-room',
    group: 'bold',
    name: 'Red Room',
    description: 'Darkroom red, deep and sultry',
    recipe: {
      exposure: -0.2, temp: 30, tint: 20, contrast: 25, blacks: -20, saturation: -20, glow: 25,
      hsl: { orange: { h: -40, s: 25 }, yellow: { h: -60 }, magenta: { h: 50 } },
      grade: { shadows: { hue: 350, sat: 55 }, midtones: { hue: 355, sat: 40 }, highlights: { hue: 15, sat: 30 } },
      vignette: { amount: -40, midpoint: 40, feather: 55 }
    }
  },
  {
    id: 'ice',
    group: 'bold',
    name: 'Ice Glow',
    description: 'Frozen blue with a cold bloom',
    recipe: {
      temp: -45, tint: -5, contrast: 10, whites: 10, saturation: -20, glow: 40, clarity: -10,
      hsl: { orange: { s: -30, l: 10 }, blue: { s: 30 }, aqua: { h: 20, s: 20 } },
      grade: { shadows: { hue: 215, sat: 35 }, highlights: { hue: 190, sat: 20 } }
    }
  },
  // ---- light & mood: tonal looks (contrast, curves, Tonal focus, glow) more than colour
  {
    id: 'low-key',
    group: 'mood',
    name: 'Low Key',
    description: 'Lit skin glows, the rest sinks into shadow',
    recipe: {
      contrast: 20, shadows: -25, blacks: -20, highlights: -5, clarity: 8, vibrance: 10,
      focus: { range: 'highlights', darken: 65, desat: 55 },
      vignette: { amount: -25, midpoint: 45, feather: 65 }
    }
  },
  {
    id: 'spotlight',
    group: 'mood',
    name: 'Spotlight',
    description: 'Only the light keeps its colour',
    recipe: {
      contrast: 15, shadows: -15, blacks: -10, glow: 15,
      focus: { range: 'highlights', darken: 85, desat: 100 },
      vignette: { amount: -20, midpoint: 50, feather: 70 }
    }
  },
  {
    id: 'high-key',
    group: 'mood',
    name: 'High Key',
    description: 'Bright, airy, soft shadows',
    recipe: { contrast: -15, highlights: -10, shadows: 35, whites: 15, blacks: 20, clarity: -10, vibrance: 8, curve: [[0, 0.08], [0.5, 0.58], [1, 1]] }
  },
  {
    id: 'chiaroscuro',
    group: 'mood',
    name: 'Chiaroscuro',
    description: 'Painterly light against deep dark',
    recipe: {
      contrast: 35, highlights: -20, shadows: -30, blacks: -30, whites: 10, clarity: 15, saturation: -10,
      curve: [[0, 0], [0.25, 0.16], [0.6, 0.66], [1, 1]],
      grade: { shadows: { hue: 30, sat: 12 }, highlights: { hue: 40, sat: 10 } },
      vignette: { amount: -35, midpoint: 40, feather: 60 }
    }
  },
  {
    id: 'shadow-play',
    group: 'mood',
    name: 'Shadow Play',
    description: 'Rich shadows, tamed bright spots',
    recipe: { contrast: 10, highlights: -45, whites: -20, shadows: 10, blacks: -15, clarity: 10, grade: { shadows: { hue: 220, sat: 10 } } }
  },
  {
    id: 'silver-glow',
    group: 'mood',
    name: 'Silver Glow',
    description: 'Muted colour, soft luminous highlights',
    recipe: { contrast: 5, highlights: -10, saturation: -45, vibrance: -10, glow: 35, clarity: -15, curve: [[0, 0.06], [1, 0.97]], grade: { highlights: { hue: 210, sat: 8 } } }
  },

  // ---- soft and film
  {
    id: 'warm-glow',
    group: 'soft',
    name: 'Warm Glow',
    description: 'Soft, warm and flattering',
    recipe: { temp: 12, contrast: -10, highlights: -15, shadows: 15, vibrance: 14, hsl: { orange: { l: 8 } }, grade: { midtones: { hue: 30, sat: 10 }, highlights: { hue: 40, sat: 20 } } }
  },
  {
    id: 'film-portrait',
    group: 'soft',
    name: 'Film Portrait',
    description: 'Creamy skin, muted greens',
    recipe: {
      temp: 6, contrast: -10, highlights: -20, shadows: 15, blacks: 15, saturation: -5, vibrance: 12, sharpen: 15,
      hsl: { orange: { s: -5, l: 8 }, green: { h: -20, s: -30 }, blue: { s: -15 } },
      grade: { shadows: { hue: 200, sat: 8 }, highlights: { hue: 45, sat: 14 } }
    }
  },
  {
    id: 'dreamy',
    group: 'soft',
    name: 'Dreamy',
    description: 'Glowing, softened detail',
    recipe: { tint: 6, clarity: -35, contrast: -10, highlights: -10, whites: 10, vibrance: 10, grade: { highlights: { hue: 40, sat: 12 } } }
  },
  {
    id: 'soft-matte',
    group: 'soft',
    name: 'Soft Matte',
    description: 'Lifted blacks, gentle contrast',
    recipe: { contrast: -25, blacks: 40, whites: -10, curve: [[0, 0.06], [0.5, 0.5], [1, 0.96]], grade: { shadows: { hue: 30, sat: 8 } } }
  },
  {
    id: 'moody',
    group: 'soft',
    name: 'Moody',
    description: 'Dark, deep and intimate',
    recipe: {
      contrast: 20, highlights: -30, shadows: -10, blacks: -10, saturation: -15, clarity: 10,
      vignette: { amount: -35, midpoint: 40, feather: 60 },
      grade: { shadows: { hue: 205, sat: 15 }, highlights: { hue: 35, sat: 10 } }
    }
  },
  {
    id: 'clean-bright',
    group: 'soft',
    name: 'Clean & Bright',
    description: 'Airy, crisp, open shadows',
    recipe: { contrast: 10, highlights: -10, shadows: 25, whites: 15, vibrance: 15, clarity: 5, sharpen: 25 }
  },
  {
    id: 'faded-pastel',
    group: 'soft',
    name: 'Faded Pastel',
    description: 'Washed, soft colour',
    recipe: { contrast: -30, blacks: 35, saturation: -20, vibrance: 15, grade: { shadows: { hue: 260, sat: 10 }, highlights: { hue: 50, sat: 12 } } }
  },

  // ---- black and white
  {
    id: 'bw-classic',
    group: 'mono',
    name: 'B&W Classic',
    description: 'Rich black and white',
    recipe: { saturation: -100, contrast: 25, clarity: 15, hsl: { red: { l: 10 }, orange: { l: 15 } }, vignette: { amount: -20, midpoint: 50, feather: 60 } }
  },
  {
    id: 'bw-soft',
    group: 'mono',
    name: 'B&W Soft',
    description: 'Gentle, low-contrast mono',
    recipe: { saturation: -100, contrast: -15, blacks: 20, highlights: -20, clarity: -15 }
  },
  {
    id: 'sepia',
    group: 'mono',
    name: 'Warm Sepia',
    description: 'Toned, vintage mono',
    recipe: { saturation: -100, contrast: 10, blacks: 10, grade: { shadows: { hue: 30, sat: 25 }, midtones: { hue: 35, sat: 20 }, highlights: { hue: 45, sat: 15 } } }
  },
  // ---- portrait
  { id: 'portrait-classic', group: 'portrait', name: 'Classic Portrait', description: 'Timeless, natural, gently polished', recipe: { contrast: 8, highlights: -20, shadows: 12, clarity: -5, vibrance: 10, sharpen: 15, hsl: { orange: { s: -5, l: 6 } }, vignette: { amount: -15, midpoint: 50, feather: 65 } } },
  { id: 'portrait-beauty', group: 'portrait', name: 'Soft Beauty', description: 'Smooth skin, luminous and soft', recipe: { contrast: -12, highlights: -25, shadows: 20, clarity: -25, glow: 12, hsl: { orange: { s: -8, l: 10 }, red: { s: -8 } }, curve: [[0, 0.05], [0.5, 0.53], [1, 0.98]] } },
  { id: 'portrait-rembrandt', group: 'portrait', name: 'Rembrandt', description: 'Painterly side light, deep shadow', recipe: { contrast: 25, highlights: -15, shadows: -30, blacks: -25, clarity: 10, saturation: -10, grade: { shadows: { hue: 30, sat: 10 }, highlights: { hue: 40, sat: 12 } }, focus: { range: 'highlights', darken: 40, desat: 20 }, vignette: { amount: -40, midpoint: 40, feather: 60 } } },
  { id: 'portrait-editorial', group: 'portrait', name: 'Editorial', description: 'Magazine crisp, muted colour', recipe: { contrast: 20, highlights: -10, whites: 10, blacks: -10, clarity: 12, saturation: -20, vibrance: 10, sharpen: 20, hsl: { orange: { s: -10 } }, grade: { shadows: { hue: 210, sat: 6 } } } },
  { id: 'portrait-studio', group: 'portrait', name: 'Studio Clean', description: 'Bright, neutral, sharp', recipe: { contrast: 12, highlights: -10, whites: 15, blacks: -8, clarity: 5, vibrance: 8, saturation: -5, sharpen: 15 } },
  { id: 'portrait-window', group: 'portrait', name: 'Window Light', description: 'Soft daylight, gentle fade', recipe: { temp: 5, contrast: -5, highlights: -30, shadows: 15, clarity: -8, vibrance: 8, grade: { shadows: { hue: 210, sat: 6 }, highlights: { hue: 45, sat: 8 } }, curve: [[0, 0.05], [1, 0.98]] } },

  // ---- pin-up & glamour
  { id: 'pinup-retro', group: 'pinup', name: 'Retro Pin-up', description: '50s colour: red lips, aqua, warm skin', recipe: { temp: 10, tint: 6, contrast: 15, vibrance: 20, saturation: 10, glow: 15, hsl: { red: { h: -5, s: 30 }, orange: { s: -5, l: 8 }, aqua: { s: 20 }, blue: { s: 15 } }, grade: { shadows: { hue: 200, sat: 10 }, highlights: { hue: 45, sat: 15 } }, curve: [[0, 0.05], [1, 0.96]], vignette: { amount: -20, midpoint: 50, feather: 65 } } },
  { id: 'pinup-technicolor', group: 'pinup', name: 'Technicolor', description: 'Saturated three-strip colour', recipe: { contrast: 25, saturation: 25, vibrance: 15, clarity: 5, hsl: { red: { s: 35 }, green: { h: 15, s: 20 }, blue: { s: 30 }, yellow: { s: 15 } }, grade: { shadows: { hue: 200, sat: 12 } }, curve: [[0, 0], [0.25, 0.2], [0.75, 0.8], [1, 1]] } },
  { id: 'pinup-kodachrome', group: 'pinup', name: 'Kodachrome', description: 'Rich reds, deep blues, warm film', recipe: { temp: 8, contrast: 18, saturation: 15, hsl: { red: { s: 25, l: -5 }, yellow: { h: -5, s: 10 }, blue: { h: -10, s: 20 }, green: { s: -10 } }, grade: { shadows: { hue: 220, sat: 10 }, highlights: { hue: 35, sat: 10 } }, curve: [[0, 0.02], [0.5, 0.5], [1, 0.97]] } },
  { id: 'pinup-hollywood', group: 'pinup', name: 'Hollywood Glamour', description: 'Silver-screen black and white glow', recipe: { saturation: -100, contrast: 20, highlights: -10, shadows: -15, whites: 10, glow: 40, clarity: -20, grade: { highlights: { hue: 40, sat: 8 } }, curve: [[0, 0], [0.25, 0.2], [0.75, 0.8], [1, 1]], vignette: { amount: -35, midpoint: 45, feather: 60 } } },
  { id: 'pinup-pastel', group: 'pinup', name: 'Pastel Pin-up', description: 'Candy pastels, lifted and soft', recipe: { contrast: -15, shadows: 25, blacks: 25, saturation: -10, vibrance: 15, glow: 15, hsl: { red: { s: -10, l: 10 }, magenta: { s: 15, l: 10 }, aqua: { s: 20, l: 10 } }, curve: [[0, 0.1], [0.5, 0.55], [1, 1]] } },

  // ---- fantasy
  { id: 'fantasy-ethereal', group: 'fantasy', name: 'Ethereal', description: 'Glowing, airy, otherworldly', recipe: { temp: -4, tint: 8, contrast: -20, highlights: -15, shadows: 25, whites: 10, clarity: -30, glow: 45, saturation: -15, grade: { midtones: { hue: 300, sat: 6 }, highlights: { hue: 200, sat: 10 } }, curve: [[0, 0.1], [1, 1]] } },
  { id: 'fantasy-dark', group: 'fantasy', name: 'Dark Fantasy', description: 'Grim, cold, moonlit drama', recipe: { temp: -10, contrast: 30, shadows: -30, blacks: -30, clarity: 20, saturation: -25, glow: 15, hsl: { green: { h: 20, s: -10 }, orange: { s: -15 } }, grade: { shadows: { hue: 200, sat: 30 }, highlights: { hue: 40, sat: 15 } }, focus: { range: 'highlights', darken: 45, desat: 35 }, vignette: { amount: -45, midpoint: 40, feather: 55 } } },
  { id: 'fantasy-forest', group: 'fantasy', name: 'Enchanted Forest', description: 'Emerald shadows, golden light', recipe: { temp: -5, tint: -8, contrast: 10, vibrance: 25, glow: 30, hsl: { green: { h: 20, s: 30, l: -10 }, yellow: { h: 20, s: 10 }, aqua: { s: 20 }, orange: { l: 6 } }, grade: { shadows: { hue: 160, sat: 25 }, highlights: { hue: 50, sat: 20 } }, vignette: { amount: -25, midpoint: 50, feather: 65 } } },
  { id: 'fantasy-fairy', group: 'fantasy', name: 'Fairy Glow', description: 'Pink and violet shimmer', recipe: { temp: 5, tint: 10, contrast: -15, shadows: 20, clarity: -25, glow: 50, vibrance: 15, hsl: { magenta: { s: 20 }, purple: { s: 20 } }, grade: { shadows: { hue: 260, sat: 15 }, highlights: { hue: 330, sat: 12 } }, curve: [[0, 0.08], [0.5, 0.55], [1, 1]] } },
  { id: 'fantasy-gothic', group: 'fantasy', name: 'Gothic', description: 'Desaturated, blood-red accents', recipe: { temp: -15, tint: 10, contrast: 30, saturation: -40, shadows: -25, blacks: -25, clarity: 15, hsl: { red: { s: 60, l: -10 } }, grade: { shadows: { hue: 260, sat: 25 }, highlights: { hue: 200, sat: 6 } }, vignette: { amount: -45, midpoint: 40, feather: 55 } } },
  { id: 'fantasy-dream', group: 'fantasy', name: 'Dreamscape', description: 'Shifted, surreal colour', recipe: { tint: 12, contrast: -10, vibrance: 30, glow: 35, hsl: { blue: { h: 30 }, green: { h: 60 }, yellow: { h: -20 } }, grade: { shadows: { hue: 260, sat: 30 }, highlights: { hue: 30, sat: 20 } }, curve: [[0, 0.08], [1, 1]] } },

  // ---- cinematic
  { id: 'cine-blockbuster', group: 'cinema', name: 'Blockbuster', description: 'Teal shadows, warm skin, punch', recipe: { temp: -5, contrast: 25, highlights: -20, shadows: -10, blacks: -15, vibrance: 10, saturation: -5, clarity: 10, hsl: { orange: { s: 15, l: 5 }, aqua: { h: 10, s: 25 }, blue: { h: -15, s: 20 } }, grade: { shadows: { hue: 195, sat: 35 }, highlights: { hue: 35, sat: 25 } }, vignette: { amount: -25, midpoint: 50, feather: 65 } } },
  { id: 'cine-bleach', group: 'cinema', name: 'Bleach Bypass', description: 'Harsh, silvery, low colour', recipe: { contrast: 40, saturation: -55, clarity: 25, highlights: -15, blacks: -20, sharpen: 20, curve: [[0, 0], [0.25, 0.18], [0.75, 0.84], [1, 1]], vignette: { amount: -30, midpoint: 50, feather: 65 } } },
  { id: 'cine-desert', group: 'cinema', name: 'Desert Heat', description: 'Sun-baked amber, faded blue', recipe: { temp: 30, contrast: 15, highlights: -20, saturation: 5, glow: 10, hsl: { orange: { s: 20 }, yellow: { h: -15, s: 10 }, blue: { s: -40 } }, grade: { shadows: { hue: 20, sat: 15 }, highlights: { hue: 35, sat: 30 } }, curve: [[0, 0.06], [1, 0.97]] } },
  { id: 'cine-nordic', group: 'cinema', name: 'Nordic Cold', description: 'Icy, quiet, desaturated', recipe: { temp: -30, contrast: 10, saturation: -30, highlights: -10, shadows: 10, clarity: 5, hsl: { orange: { s: -20 }, blue: { s: 10 } }, grade: { shadows: { hue: 210, sat: 20 }, highlights: { hue: 195, sat: 8 } }, curve: [[0, 0.06], [1, 0.98]] } },
  { id: 'cine-night', group: 'cinema', name: 'Night City', description: 'Sodium orange against cyan', recipe: { temp: -20, tint: 10, contrast: 25, blacks: -20, vibrance: 30, glow: 35, hsl: { orange: { h: -10, s: 25 }, aqua: { s: 35 }, blue: { s: 30 } }, grade: { shadows: { hue: 220, sat: 35 }, highlights: { hue: 30, sat: 25 } }, vignette: { amount: -30, midpoint: 50, feather: 65 } } },

  // ---- vintage
  { id: 'vintage-polaroid', group: 'vintage', name: 'Polaroid', description: 'Instant film: soft, cyan-cast, faded', recipe: { temp: 12, tint: -6, contrast: -15, blacks: 25, whites: -15, saturation: -15, hsl: { green: { h: -10 }, aqua: { h: -10 } }, grade: { shadows: { hue: 190, sat: 15 }, highlights: { hue: 50, sat: 15 } }, curve: [[0, 0.12], [0.5, 0.52], [1, 0.9]], vignette: { amount: -25, midpoint: 50, feather: 65 } } },
  { id: 'vintage-70s', group: 'vintage', name: '70s Film', description: 'Warm, amber, nostalgic', recipe: { temp: 20, tint: 8, contrast: 5, saturation: -10, glow: 10, hsl: { orange: { s: 15 }, yellow: { h: -10, s: 15 }, green: { h: -20, s: -20 }, blue: { s: -30 } }, grade: { shadows: { hue: 30, sat: 20 }, highlights: { hue: 45, sat: 20 } }, curve: [[0, 0.08], [1, 0.94]] } },
  { id: 'vintage-faded', group: 'vintage', name: 'Faded Print', description: 'Old photo-album wash', recipe: { contrast: -20, blacks: 30, whites: -20, saturation: -25, grade: { shadows: { hue: 220, sat: 10 }, highlights: { hue: 40, sat: 10 } }, curve: [[0, 0.14], [0.5, 0.5], [1, 0.9]] } },
  { id: 'vintage-cross', group: 'vintage', name: 'Cross Process', description: 'Yellow-green highlights, cyan shadows', recipe: { tint: -10, contrast: 20, saturation: 15, hsl: { blue: { s: -20 }, yellow: { h: -10, s: 20 }, green: { h: 20, s: 15 } }, grade: { shadows: { hue: 180, sat: 30 }, highlights: { hue: 60, sat: 30 } }, curve: [[0, 0], [0.25, 0.2], [0.75, 0.82], [1, 1]] } },
  { id: 'vintage-lomo', group: 'vintage', name: 'Lomo', description: 'Punchy colour, heavy vignette', recipe: { contrast: 30, saturation: 25, vibrance: 10, clarity: 10, hsl: { red: { s: 15 }, blue: { s: 20 } }, grade: { shadows: { hue: 230, sat: 20 }, highlights: { hue: 50, sat: 15 } }, curve: [[0, 0], [0.25, 0.18], [0.75, 0.82], [1, 1]], vignette: { amount: -60, midpoint: 35, feather: 55 } } }
]

/** Colour (white balance) suggestions: a shift on top of the photo's corrected white balance, kept when looks change. */
export interface Tone { id: string; name: string; temp: number; tint: number; swatch: string }
export const TONES: Tone[] = [
  { id: 'as-corrected', name: 'Corrected', temp: 0, tint: 0, swatch: '#d9d4cc' },
  { id: 'warmer', name: 'Warmer', temp: 15, tint: 0, swatch: '#e8c99a' },
  { id: 'golden', name: 'Golden', temp: 28, tint: 6, swatch: '#e6b45c' },
  { id: 'peach', name: 'Peach', temp: 16, tint: 14, swatch: '#efb49a' },
  { id: 'rosy', name: 'Rosy', temp: 6, tint: 22, swatch: '#e7a3b4' },
  { id: 'magenta', name: 'Magenta', temp: -4, tint: 30, swatch: '#cf8fcf' },
  { id: 'cooler', name: 'Cooler', temp: -15, tint: 0, swatch: '#a9bfd9' },
  { id: 'teal', name: 'Teal', temp: -18, tint: -14, swatch: '#8cc2c0' },
  { id: 'fresh', name: 'Fresh green', temp: 0, tint: -16, swatch: '#b5cf9c' }
]

/** Technicolor-style accent saturation added by Colour pop: the bright accents (red heels, tattoo ink, dyed hair)
 *  get richer. Skin sits between red and orange, so orange is pulled back a little to cancel the red boost's spill:
 *  on test swatches accents gain about 25-35% colour, skin under 10%. */
const POP: Partial<Record<HslBand, number>> = { red: 35, orange: -18, magenta: 25, purple: 20, blue: 25, aqua: 20, green: 15, yellow: 10 }

/**
 * A look with Colour pop: its own character, plus richer accent colours. Looks that are meant
 * to be colourless (black and white, bleach bypass) or are already that saturated (Technicolor) are left as they are.
 */
export function withPop(r: Recipe, group?: string, k = 1): Recipe {
  if (k <= 0 || group === 'mono' || (r.saturation ?? 0) <= -50 || (r.saturation ?? 0) >= 20) return r
  const clamp = (v: number): number => Math.max(-100, Math.min(100, Math.round(v)))
  const hsl: NonNullable<Recipe['hsl']> = { ...r.hsl }
  for (const [b, add] of Object.entries(POP) as [HslBand, number][]) hsl[b] = { ...hsl[b], s: clamp((hsl[b]?.s ?? 0) + add * k) }
  return { ...r, hsl }
}
