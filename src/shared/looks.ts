// Built-in looks for the Edit gallery. A look is only the creative part of a recipe: applying one keeps the photo's own
// exposure, white balance and retouching (see withLook in grade.ts). Values were tuned on warm, intimate indoor portraits.
import type { Recipe } from './grade'

export interface Look { id: string; name: string; description: string; recipe: Recipe }

export const LOOKS: Look[] = [
  { id: 'natural', name: 'Natural', description: 'Just your corrections, no style', recipe: {} },
  {
    id: 'warm-glow',
    name: 'Warm Glow',
    description: 'Soft, warm and flattering',
    recipe: { contrast: -10, highlights: -15, shadows: 15, vibrance: 10, hsl: { orange: { l: 8 } }, grade: { midtones: { hue: 30, sat: 8 }, highlights: { hue: 40, sat: 18 } } }
  },
  {
    id: 'film-portrait',
    name: 'Film Portrait',
    description: 'Creamy skin, muted greens, gentle grain-less film',
    recipe: {
      contrast: -10, highlights: -20, shadows: 15, blacks: 15, saturation: -8, vibrance: 8, sharpen: 15,
      hsl: { orange: { s: -5, l: 8 }, green: { h: -20, s: -30 }, blue: { s: -20 } },
      grade: { shadows: { hue: 200, sat: 6 }, highlights: { hue: 45, sat: 12 } }
    }
  },
  {
    id: 'golden-hour',
    name: 'Golden Hour',
    description: 'Late-sun amber light',
    recipe: { contrast: 5, vibrance: 12, vignette: { amount: -15, midpoint: 50, feather: 60 }, grade: { shadows: { hue: 25, sat: 8 }, midtones: { hue: 35, sat: 14 }, highlights: { hue: 42, sat: 28 } } }
  },
  {
    id: 'soft-matte',
    name: 'Soft Matte',
    description: 'Lifted blacks, low contrast',
    recipe: { contrast: -25, blacks: 40, whites: -10, saturation: -10, curve: [[0, 0.06], [0.5, 0.5], [1, 0.96]], grade: { shadows: { hue: 30, sat: 6 } } }
  },
  {
    id: 'dreamy',
    name: 'Dreamy',
    description: 'Glowing, softened detail',
    recipe: { clarity: -35, contrast: -10, highlights: -10, whites: 10, grade: { highlights: { hue: 40, sat: 10 } } }
  },
  {
    id: 'blush',
    name: 'Blush',
    description: 'Pink-warm, romantic',
    recipe: { contrast: -10, clarity: -10, saturation: -5, hsl: { red: { l: 8 }, orange: { l: 6 } }, grade: { midtones: { hue: 15, sat: 8 }, highlights: { hue: 345, sat: 12 } } }
  },
  {
    id: 'moody',
    name: 'Moody',
    description: 'Dark, deep and intimate',
    recipe: {
      contrast: 20, highlights: -30, shadows: -10, blacks: -10, saturation: -20, clarity: 10,
      vignette: { amount: -35, midpoint: 40, feather: 60 },
      grade: { shadows: { hue: 205, sat: 15 }, highlights: { hue: 35, sat: 8 } }
    }
  },
  {
    id: 'cinematic',
    name: 'Cinematic',
    description: 'Teal shadows, warm skin',
    recipe: {
      contrast: 15, vignette: { amount: -20, midpoint: 50, feather: 50 },
      hsl: { orange: { s: 10 }, blue: { h: -15 }, aqua: { s: -10 } },
      grade: { shadows: { hue: 195, sat: 22 }, highlights: { hue: 32, sat: 20 } }
    }
  },
  {
    id: 'clean-bright',
    name: 'Clean & Bright',
    description: 'Airy, crisp, open shadows',
    recipe: { contrast: 10, highlights: -10, shadows: 25, whites: 15, vibrance: 12, clarity: 5, sharpen: 25 }
  },
  {
    id: 'faded-pastel',
    name: 'Faded Pastel',
    description: 'Washed, soft colour',
    recipe: { contrast: -30, blacks: 35, saturation: -25, vibrance: 10, grade: { shadows: { hue: 260, sat: 8 }, highlights: { hue: 50, sat: 10 } } }
  },
  {
    id: 'bw-classic',
    name: 'B&W Classic',
    description: 'Rich black and white',
    recipe: { saturation: -100, contrast: 25, clarity: 15, hsl: { red: { l: 10 }, orange: { l: 15 } }, vignette: { amount: -20, midpoint: 50, feather: 60 } }
  },
  {
    id: 'bw-soft',
    name: 'B&W Soft',
    description: 'Gentle, low-contrast mono',
    recipe: { saturation: -100, contrast: -15, blacks: 20, highlights: -20, clarity: -15 }
  }
]
