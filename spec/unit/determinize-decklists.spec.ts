import { expect } from 'chai';
import { ControllerHandlerState, ControllerState } from '@cards-ts/core';
import { Controllers } from '@cards-ts/pocket-tcg/dist/controllers/controllers.js';
import { PocketTCGDeterminization, MetaDeck } from '../../src/adapters/pocket-tcg/determinization.js';
import { GameContext } from '../../src/utils/game-context.js';
import { MockCardRepository } from '../helpers/test-utils.js';
import { StateBuilder } from '../helpers/state-builder.js';
import { createGameAdapterConfig } from '../helpers/test-helpers.js';
import { createWaitingGameStateForMCTS } from '../helpers/test-state-builder.js';

/** Replaces Math.random with a seeded generator (mulberry32) until the returned function is called. */
function seedMathRandom(seed: number): () => void {
    const original = Math.random;
    let state = seed;
    Math.random = () => {
        state = (state + 0x6D2B79F5) | 0;
        const mixed = Math.imul(state ^ (state >>> 15), 1 | state);
        const t = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    return () => {
        Math.random = original;
    };
}

/*
 * What a determinization may deal each player. We know our own deck list, so our deck must be exactly that
 * list less every card of ours we can see. The opponent's list is hidden: their cards must come from the
 * meta deck that best fits what they have shown, and nothing of their real list may leak in.
 */

const OUR_LIST = [ 'basic-creature', 'evolved-creature', 'fragile-pokemon', 'high-hp-creature', 'basic-supporter', 'full-heal-supporter', 'basic-tool', 'strong-attacker' ]
    .flatMap(templateId => [ templateId, templateId ]);
// Hand, field (both stages of the evolved active), the tool on it and the discard: one copy each.
const OUR_HAND = [ 'high-hp-creature', 'full-heal-supporter' ];
const OUR_DECK_LEFT = [ 'basic-creature', 'evolved-creature', 'fragile-pokemon', 'high-hp-creature', 'basic-supporter', 'full-heal-supporter', 'basic-tool', 'strong-attacker', 'strong-attacker' ];

// The opponent's real list: nothing in it is in any meta deck, so any of it showing up is a leak.
const OPPONENT_REAL_LIST = Array<string>(10).fill('healing-creature');
const OPPONENT_HAND_SIZE = 3;
const OPPONENT_DECK_SIZE = 5;

const TANK: MetaDeck = { cards: { 'tank-pokemon': 2, 'weak-defender': 2, 'bench-sniper': 2, 'basic-supporter': 2, '20-hp-heal-supporter': 2 }, energyTypes: [ 'fighting' ] };
const TANK_FIRE: MetaDeck = { cards: { 'tank-pokemon': 2, 'weak-defender': 2, 'basic-creature': 2, 'basic-supporter': 2, '20-hp-heal-supporter': 2 }, energyTypes: [ 'fire' ] };
const UNRELATED: MetaDeck = { cards: { 'basic-creature': 4, 'evolved-creature': 4, 'multi-attack-creature': 2 }, energyTypes: [ 'fire' ] };

function view(opponentEnergy: string[]): ControllerHandlerState<Controllers> {
    const cardRepository = new MockCardRepository();
    const config = createGameAdapterConfig(cardRepository);
    const state = createWaitingGameStateForMCTS(StateBuilder.combine(
        StateBuilder.withCreatures(0, 'basic-creature', [ 'fragile-pokemon' ]),
        StateBuilder.withCreatures(1, 'tank-pokemon', [ 'weak-defender' ]),
        StateBuilder.withHand(0, OUR_HAND.map(templateId => ({ templateId }))),
        StateBuilder.withDeck(0, OUR_DECK_LEFT.map(() => ({ templateId: 'basic-creature' }))),
        StateBuilder.withHand(1, Array.from({ length: OPPONENT_HAND_SIZE }, () => ({ templateId: 'healing-creature' }))),
        StateBuilder.withDeck(1, Array.from({ length: OPPONENT_DECK_SIZE }, () => ({ templateId: 'healing-creature' }))),
        (built: ControllerState<Controllers>) => {
            // Our active evolved from the basic below it, wears a tool, and one supporter is in our discard.
            built.field.creatures[0][0].evolutionStack.push({ templateId: 'evolved-creature', instanceId: 'evolved-creature-0' });
            built.tools.attachedTools[built.field.creatures[0][0].fieldInstanceId] = { templateId: 'basic-tool', instanceId: 'basic-tool-0' };
            built.discard[0] = [{ templateId: 'basic-supporter', instanceId: 'basic-supporter-0', type: 'supporter' }];
            (built.params as { initialDecks?: string[][] }).initialDecks = [ OUR_LIST, OPPONENT_REAL_LIST ];
            built.energy.availableTypes = [[ 'fire' ], opponentEnergy ] as typeof built.energy.availableTypes;
        },
    ), cardRepository);
    return new GameContext(state, config).handlerData;
}

function deal(handlerData: ControllerHandlerState<Controllers>, metaDecks: Record<string, MetaDeck>, seed: number) {
    const restore = seedMathRandom(seed);
    try {
        const dealt = new PocketTCGDeterminization(new MockCardRepository(), metaDecks).determinize(handlerData as never);
        return { ourDeck: dealt.deck[0].map(card => card.templateId), opponent: [ ...dealt.hand[1], ...dealt.deck[1] ].map(card => card.templateId), dealt };
    } finally {
        restore();
    }
}

const sorted = (cards: string[]) => [ ...cards ].sort();

describe('Determinizing from deck lists', () => {
    it('deals our deck as exactly our list less our hand, field stacks, tools and discard', () => {
        const handlerData = view([ 'fighting' ]);
        for (let seed = 1; seed <= 20; seed++) {
            expect(sorted(deal(handlerData, { TANK }, seed).ourDeck)).to.deep.equal(sorted(OUR_DECK_LEFT));
        }
    });

    it('does the same without meta decks, since our own list does not depend on them', () => {
        expect(sorted(deal(view([ 'fighting' ]), {}, 1).ourDeck)).to.deep.equal(sorted(OUR_DECK_LEFT));
    });

    it('keeps our hand as it is', () => {
        const { dealt } = deal(view([ 'fighting' ]), { TANK }, 1);
        expect(dealt.hand[0].map(card => card.templateId)).to.deep.equal(OUR_HAND);
    });

    it('deals the opponent the best-fitting meta deck less what they have shown, never their real list', () => {
        const handlerData = view([ 'fighting' ]);
        const tankLeft = sorted([ 'tank-pokemon', 'weak-defender', 'bench-sniper', 'bench-sniper', 'basic-supporter', 'basic-supporter', '20-hp-heal-supporter', '20-hp-heal-supporter' ]);
        for (let seed = 1; seed <= 20; seed++) {
            const { opponent, dealt } = deal(handlerData, { TANK, UNRELATED }, seed);
            expect(dealt.hand[1]).to.have.length(OPPONENT_HAND_SIZE);
            expect(dealt.deck[1]).to.have.length(OPPONENT_DECK_SIZE);
            expect(opponent).to.not.include('healing-creature');
            expect(sorted(opponent)).to.deep.equal(tankLeft);
        }
    });

    it('uses the opponent\'s energy types to choose between lists that fit their cards equally', () => {
        const handlerData = view([ 'fire' ]);
        for (let seed = 1; seed <= 20; seed++) {
            const { opponent } = deal(handlerData, { TANK, TANK_FIRE }, seed);
            expect(opponent).to.include('basic-creature');
            expect(opponent).to.not.include('bench-sniper');
        }
    });

    it('spreads determinizations over lists that fit equally well', () => {
        const handlerData = view([ 'water' ]);
        const picked = new Set<string>();
        for (let seed = 1; seed <= 40; seed++) {
            picked.add(deal(handlerData, { TANK, TANK_FIRE }, seed).opponent.includes('bench-sniper') ? 'TANK' : 'TANK_FIRE');
        }
        expect([ ...picked ].sort()).to.deep.equal([ 'TANK', 'TANK_FIRE' ]);
    });
});
