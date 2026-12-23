import { expect } from 'chai';
import { ControllerState } from '@cards-ts/core';
import { gameFactory } from '@cards-ts/pocket-tcg/dist/game-factory.js';
import { GameSetup } from '@cards-ts/pocket-tcg/dist/game-setup.js';
import type { HandlerData } from '@cards-ts/pocket-tcg/dist/game-handler.js';
import type { Controllers } from '@cards-ts/pocket-tcg/dist/controllers/controllers.js';
import type { CreatureData } from '@cards-ts/pocket-tcg/dist/repository/card-types.js';
import { AttackResponseMessage } from '@cards-ts/pocket-tcg/dist/messages/response/attack-response-message.js';
import { isPendingCardSelection } from '@cards-ts/pocket-tcg/dist/effects/pending-selection-types.js';
import { PocketTCGDeterminization } from '../../src/adapters/pocket-tcg/determinization.js';
import { ISMCTS } from '../../src/modular/ismcts.js';
import { StateBuilder } from '../helpers/state-builder.js';
import { createMockCardRepository } from '../helpers/test-utils.js';
import { createGameAdapterConfig, createTestPlayers, initializePassiveEffectsForTestState } from '../helpers/test-helpers.js';

/** Discards a card of its owner's choice from its owner's hand, like Gourgeist's Soul Shot */
const HAND_DISCARDER: CreatureData = {
    templateId: 'hand-discarder',
    name: 'Hand Discarder',
    maxHp: 100,
    type: 'psychic',
    weakness: 'darkness',
    retreatCost: 1,
    attacks: [{
        name: 'Discard From Own Hand',
        damage: 10,
        energyRequirements: [{ type: 'psychic', amount: 1 }],
        effects: [{
            type: 'move-cards',
            source: { type: 'multi-choice', chooser: 'self', player: 'self', location: 'hand', count: 1 },
            destination: { location: 'discard' },
        }],
    }],
};

/** Discards a Supporter of its owner's choice from the opponent's hand, like Mega Absol ex's Darkness Claw */
const HAND_RAIDER: CreatureData = {
    templateId: 'hand-raider',
    name: 'Hand Raider',
    maxHp: 100,
    type: 'darkness',
    weakness: 'fighting',
    retreatCost: 1,
    attacks: [{
        name: 'Discard From Opponent Hand',
        damage: 10,
        energyRequirements: [{ type: 'darkness', amount: 1 }],
        effects: [{
            type: 'move-cards',
            source: { type: 'multi-choice', chooser: 'self', player: 'opponent', location: 'hand', criteria: { cardType: 'supporter' }, count: 1 },
            destination: { location: 'discard' },
        }],
    }],
};

const repository = createMockCardRepository({ creatures: [ HAND_DISCARDER, HAND_RAIDER ] });

/** Plays player 0's first attack and returns player 0's view at the card selection it asks for */
function handlerDataAtCardSelection(customizer: (state: ControllerState<Controllers>) => void): HandlerData {
    let captured: HandlerData | undefined;
    let attacked = false;
    const players = createTestPlayers((data, queue) => {
        if (data.players.position !== 0) {
            return;
        }
        if (data.turnState.pendingSelection && isPendingCardSelection(data.turnState.pendingSelection)) {
            captured ??= data;
            return;
        }
        if (!attacked) {
            attacked = true;
            queue.push(new AttackResponseMessage(0));
        }
    });
    const state = StateBuilder.createActionPhaseState(customizer) as unknown as ControllerState<Controllers>;
    initializePassiveEffectsForTestState(state, repository);
    const driver = gameFactory(repository).getGameDriver(players, new GameSetup().getDefaultParams(), [ 'P0', 'P1' ], state);
    for (let step = 0; step < 10 && !captured; step++) {
        driver.resume();
        driver.handleSyncResponses();
    }
    if (!captured) {
        throw new Error('The attack never asked player 0 to select a card');
    }
    return captured;
}

describe('Determinization keeps the cards a pending card selection offers', () => {
    const determinization = new PocketTCGDeterminization(repository);

    it('keeps our own hand\'s instanceIds when we choose a card from our hand', () => {
        const handlerData = handlerDataAtCardSelection(StateBuilder.combine(
            StateBuilder.withCreatures(0, 'hand-discarder'),
            StateBuilder.withEnergy('hand-discarder-0', { psychic: 1 }),
            StateBuilder.withCreatures(1, 'basic-creature'),
            StateBuilder.withHand(0, [{ templateId: 'basic-creature' }, { templateId: 'basic-supporter', type: 'supporter' }]),
        ));
        const selection = handlerData.turnState.pendingSelection;
        if (!selection || !isPendingCardSelection(selection)) {
            throw new Error('expected a pending card selection');
        }

        const state = determinization.determinize(handlerData);

        expect(state.hand[0].map(card => card.instanceId)).to.include.members(selection.availableCards.map(card => card.instanceId));
    });

    it('puts the opponent\'s revealed cards into their determinized hand without changing its size', () => {
        const handlerData = handlerDataAtCardSelection(StateBuilder.combine(
            StateBuilder.withCreatures(0, 'hand-raider'),
            StateBuilder.withEnergy('hand-raider-0', { darkness: 1 }),
            StateBuilder.withCreatures(1, 'basic-creature'),
            StateBuilder.withHand(1, [{ templateId: 'basic-supporter', type: 'supporter' }, { templateId: '20-hp-heal-supporter', type: 'supporter' }, { templateId: 'basic-item', type: 'item' }]),
            StateBuilder.withDeck(1, Array.from({ length: 5 }, () => ({ templateId: 'basic-creature' }))),
        ));
        const selection = handlerData.turnState.pendingSelection;
        if (!selection || !isPendingCardSelection(selection)) {
            throw new Error('expected a pending card selection');
        }
        expect(selection.ownerId).to.equal(1);

        const state = determinization.determinize(handlerData);

        expect(state.hand[1].map(card => card.instanceId)).to.include.members(selection.availableCards.map(card => card.instanceId));
        expect(state.hand[1]).to.have.length(handlerData.hand.sizes[1]);
    });

    for (const [ name, customizer ] of [
        [ 'our own hand', StateBuilder.combine(
            StateBuilder.withCreatures(0, 'hand-discarder'),
            StateBuilder.withEnergy('hand-discarder-0', { psychic: 1 }),
            StateBuilder.withCreatures(1, 'basic-creature'),
            StateBuilder.withHand(0, [{ templateId: 'basic-creature' }, { templateId: 'basic-supporter', type: 'supporter' }]),
        ) ],
        [ 'the opponent\'s hand', StateBuilder.combine(
            StateBuilder.withCreatures(0, 'hand-raider'),
            StateBuilder.withEnergy('hand-raider-0', { darkness: 1 }),
            StateBuilder.withCreatures(1, 'basic-creature'),
            StateBuilder.withHand(1, [{ templateId: 'basic-supporter', type: 'supporter' }, { templateId: '20-hp-heal-supporter', type: 'supporter' }, { templateId: 'basic-creature' }]),
            StateBuilder.withDeck(1, Array.from({ length: 5 }, () => ({ templateId: 'basic-creature' }))),
        ) ],
    ] as const) {
        it(`lets the search expand a selection from ${name}`, function(this: Mocha.Context) {
            this.timeout(20000);
            const handlerData = handlerDataAtCardSelection(customizer);

            // Before the fix every iteration threw while applying the selection, leaving the tree with no children
            const actions = new ISMCTS(createGameAdapterConfig(repository))
                .getActionsFromHandlerData(handlerData, [ 'select-card-response' ], { iterations: 10, maxDepth: 5 });

            expect(actions.length).to.be.greaterThan(0);
        });
    }
});
