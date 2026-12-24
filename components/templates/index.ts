import { ParishIdentity } from './ParishIdentity';
import { WelcomeQuote } from './WelcomeQuote';
import { General } from './General';
import { MassSchedule } from './MassSchedule';
import { WeeklyAssociation } from './WeeklyAssociation';
import { SanctuaryCandle } from './SanctuaryCandle';
import { AppPromo } from './AppPromo';
import { Poster } from './Poster';
import { ExternalUrl } from './ExternalUrl';
import { VideoLoop } from './VideoLoop';

export { ParishIdentity, WelcomeQuote, General, MassSchedule, WeeklyAssociation, SanctuaryCandle, AppPromo, Poster, ExternalUrl, VideoLoop };

export const templates = {
  parish_identity: {
    component: ParishIdentity,
    defaultDurationSec: 10,
    defaultWeight: 0.4,
    label: 'Parish Identity',
    description: 'Logo, parish name, and mission tagline on a navy background.',
  },
  welcome_quote: {
    component: WelcomeQuote,
    defaultDurationSec: 12,
    defaultWeight: 0.6,
    label: 'Welcome Quote',
    description: 'Scripture, Pope quote, or parish mission on a cream background.',
  },
  general: {
    component: General,
    defaultDurationSec: 18,
    defaultWeight: 1.0,
    label: 'General Announcement',
    description: 'Headline, body copy, optional meta line and background image.',
  },
  mass_schedule: {
    component: MassSchedule,
    defaultDurationSec: 22,
    defaultWeight: 1.5,
    label: 'Mass Intentions',
    description: 'Weekend and daily Mass times + intentions on one slide. Paste-to-parse.',
  },
  weekly_association: {
    component: WeeklyAssociation,
    defaultDurationSec: 18,
    defaultWeight: 1.0,
    label: 'Weekly Mass Association',
    description: 'The names enrolled in this week\'s Mass Association.',
  },
  sanctuary_candle: {
    component: SanctuaryCandle,
    defaultDurationSec: 20,
    defaultWeight: 0.8,
    label: 'Sanctuary Candle',
    description: 'Animated candle with the name of the honored or remembered person.',
  },
  app_promo: {
    component: AppPromo,
    defaultDurationSec: 15,
    defaultWeight: 0.5,
    label: 'App Promo',
    description: 'Your Parish in Your Pocket — promotes the parish mobile app.',
  },
  poster: {
    component: Poster,
    defaultDurationSec: 15,
    defaultWeight: 1.0,
    label: 'Poster / Flyer',
    description: 'A finished flyer, full screen, with an optional caption and QR code.',
  },
  external_url: {
    component: ExternalUrl,
    // A web page is normally the whole show (a display's default content or
    // an override); in a rotation it gets a generous turn.
    defaultDurationSec: 60,
    defaultWeight: 1.0,
    label: 'Web page',
    description: 'A live web page full screen: the Prayer Wall, a livestream page, a parish site.',
  },
  video_loop: {
    component: VideoLoop,
    // One video, looping, for as long as the override lasts; the player's
    // single-slide rule means the duration only matters in a rotation.
    defaultDurationSec: 3600,
    defaultWeight: 1.0,
    label: 'Video',
    description: 'A video full screen, looping (made by a video override; not an authored slide).',
  },
} as const;

export type TemplateKey = keyof typeof templates;
