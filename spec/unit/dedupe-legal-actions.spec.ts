import { expect } from 'chai';
import { ResponseMessage } from '@cards-ts/pocket-tcg/dist/messages/response-message.js';
import { Controllers } from '@cards-ts/pocket-tcg/dist/controllers/controllers.js';
import { ControllerState } from '@cards-ts/core';
import { LegalActionsGenerator } from '../../src/legal-actions-generator.js';
import { MAIN_ACTION_RESPONSE_TYPES } from '../../src/adapters/pocket-tcg/response-types.js';
import { GameContext } from '../../src/utils/game-context.js';
import { getActionKey } from '../../src/utils/action-key.js';
import { MockCardRepository } from '../helpers/test-utils.js';
import { StateBuilder } from '../helpers/state-builder.js';
import { createGameAdapterConfig } from '../helpers/test-helpers.js';
import { createWaitingGameStateForMCTS } from '../helpers/test-state-builder.js';

/*
 * Each legal move is listed once. A random rollout picks uniformly from the list, so a move generated twice (an
 * evolution offered as both a play-card and an evolve response, or two copies of one card in hand) would be played
 * twice as often as its alternatives.
 */

function legalActions(state: ControllerState<Controllers>, cardRepository: MockCardRepository): ResponseMessage[] {
    const config = createGameAdapterConfig(cardRepository);
    return new LegalActionsGenerator<ResponseMessage, Controllers>(config.actionsGenerator)
        .generateLegalActions(new GameContext(state, config), MAIN_ACTION_RESPONSE_TYPES);
}

describe('Legal actions are listed once each', () => {
    const cardRepository = new MockCardRepository();
    const state = () => createWaitingGameStateForMCTS(StateBuilder.combine(
        StateBuilder.withCreatures(0, 'basic-creature'),
        StateBuilder.withCreatures(1, 'basic-creature'),
        StateBuilder.withTurnNumber(3),
        StateBuilder.withHand(0, [
            { templateId: 'evolved-creature', type: 'creature' },
            { templateId: 'basic-creature', type: 'creature' },
            { templateId: 'basic-creature', type: 'creature' },
        ]),
    ), cardRepository);

    it('offers the evolution once, though play-card and evolve both generate it', () => {
        const evolutions = legalActions(state(), cardRepository).filter(action => action.type === 'evolve-response');
        expect(evolutions).to.have.length(1);
    });

    it('offers one play of a card held twice', () => {
        const plays = legalActions(state(), cardRepository)
            .filter(action => action.type === 'play-card-response' && (action as { templateId?: string }).templateId === 'basic-creature');
        expect(plays).to.have.length(1);
    });

    it('lists no move twice', () => {
        const keys = legalActions(state(), cardRepository).map(getActionKey);
        expect(keys.length).to.be.greaterThan(2);
        expect(new Set(keys).size).to.equal(keys.length);
    });
});
