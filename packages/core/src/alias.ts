/**
 * Random alias generation. Aliases are never user-chosen: a chosen name is a
 * fingerprint. word-word-NNNN stays readable over the phone while giving
 * plenty of collision room on a single relay.
 */
import { randomInt } from './crypto.js';

const WORDS = [
  'amber', 'aspen', 'atlas', 'basil', 'birch', 'blaze', 'bloom', 'breeze',
  'brook', 'cedar', 'cliff', 'cloud', 'clover', 'cobalt', 'comet', 'coral',
  'crane', 'creek', 'crest', 'dawn', 'delta', 'drift', 'dune', 'dusk',
  'ember', 'fable', 'falcon', 'fern', 'finch', 'fjord', 'flint', 'frost',
  'gale', 'glade', 'glen', 'grove', 'harbor', 'hazel', 'heron', 'holly',
  'indigo', 'iris', 'ivory', 'jade', 'juniper', 'kelp', 'lark', 'laurel',
  'lily', 'linden', 'lotus', 'lunar', 'maple', 'marsh', 'meadow', 'mesa',
  'mist', 'moss', 'north', 'oak', 'ocean', 'olive', 'onyx', 'opal',
  'orchid', 'osprey', 'otter', 'pearl', 'pebble', 'pine', 'plume', 'prairie',
  'quartz', 'quill', 'rain', 'raven', 'reed', 'ridge', 'river', 'robin',
  'rowan', 'sage', 'shale', 'shore', 'sierra', 'sky', 'slate', 'sparrow',
  'spruce', 'star', 'stone', 'storm', 'summit', 'swan', 'thistle', 'tide',
  'timber', 'topaz', 'trail', 'tundra', 'vale', 'violet', 'wren', 'zephyr',
];

export function randomAliasLocalPart(): string {
  const w1 = WORDS[randomInt(WORDS.length)];
  const w2 = WORDS[randomInt(WORDS.length)];
  return `${w1}-${w2}-${randomInt(10000)}`;
}
