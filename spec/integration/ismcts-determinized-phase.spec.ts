import { gameFactory } from '@cards-ts/pocket-tcg/dist/game-factory.js';
import { GameSetup } from '@cards-ts/pocket-tcg/dist/game-setup.js';
import { HandlerData } from '@cards-ts/pocket-tcg/dist/game-handler.js';
import { ResponseMessage } from '@cards-ts/pocket-tcg/dist/messages/response-message.js';
import { PlayCardResponseMessage } from '@cards-ts/pocket-tcg/dist/messages/response/play-card-response-message.js';
import { SetupCompleteResponseMessage } from '@cards-ts/pocket-tcg/dist/messages/response/setup-complete-response-message.js';
import { SelectChoiceResponseMessage } from '@cards-ts/pocket-tcg/dist/messages/response/select-choice-response-message.js';
import { expect } from 'chai';
import { GameContext } from '../../src/utils/game-context.js';
import { StateBuilder } from '../helpers/state-builder.js';
import { MockCardRepository } from '../helpers/test-utils.js';
import { createGameAdapterConfig, createTestPlayers } from '../helpers/test-helpers.js';

const repository = new MockCardRepository({
    supporters: new Map([[ 'switch-choice', {
        templateId: 'switch-choice',
        name: 'Switch Choice',
        effects: [{
            type: 'choice-delegation',
            choice: { type: 'single-choice', chooser: 'self', choices: [{ name: 'Switch', value: 'Switch' }, { name: 'Stay', value: 'Stay' }] },
            options: [
                { name: 'Switch', effects: [{ type: 'switch', target: { type: 'fixed', player: 'self', position: 'active' }, switchWith: { type: 'single-choice', chooser: 'self', criteria: { player: 'self', location: 'field', position: 'bench' }}}] },
                { name: 'Stay', effects: [{ type: 'hp', operation: 'heal', amount: { type: 'constant', value: 10 }, target: { type: 'fixed', player: 'self', position: 'active' }}] },
            ],
        }],
    }]]),
});

type Decision = { data: HandlerData, expected: ResponseMessage['type'][] };

/**
 * Plays a real game with scripted responses and returns what player 0 sees at the first decision matching `wanted`.
 */
const reachDecision = (respond: (data: HandlerData) => ResponseMessage, wanted: (data: HandlerData) => boolean, state?: ReturnType<typeof StateBuilder.createActionPhaseState>): HandlerData => {
    let found: HandlerData | undefined;
    const handle = (data: HandlerData, queue: { push(response: ResponseMessage): void }) => {
        if (!found && data.players.position === 0 && wanted(data)) {
            found = data;
        } else if (!found) {
            queue.push(respond(data));
        }
    };
    const deck = Array(20).fill('basic-creature');
    const params = { ...new GameSetup().getDefaultParams(), initialDecks: [ deck, deck ] };
    const driver = gameFactory(repository).getGameDriver(createTestPlayers(handle), params, [ 'a', 'b' ], state);
    driver.resume();
    for (let i = 0; i < 20 && !found; i++) {
        driver.handleSyncResponses();
        driver.resume();
    }
    expect(found, 'the game should reach the decision').to.not.equal(undefined);
    return found as HandlerData;
};

// The response types the search is asked for after one player takes an action in its determinized state
const decisionsAfter = (data: HandlerData, action: ResponseMessage): ResponseMessage['type'][] => {
    const config = createGameAdapterConfig(repository);
    const context = new GameContext(config.determinization.determinize(data), config);
    return context.resumeAndCapture(action).capturedResponseTypes;
};

describe('Searching from a determinized decision', () => {
    it('asks the other player to set up after the first one does', () => {
        const data = reachDecision(() => new SetupCompleteResponseMessage('basic-creature', []), () => true);

        expect(decisionsAfter(data, new SetupCompleteResponseMessage('basic-creature', []))).to.deep.equal([ 'setup-complete' ]);
    });

    it('deals a Basic creature to a player who has yet to set up', () => {
        const manySupporters = new MockCardRepository({
            supporters: new Map(Array.from({ length: 60 }, (_, i) => [ `filler-${i}`, { templateId: `filler-${i}`, name: `Filler ${i}`, effects: [] }])),
        });
        const data = reachDecision(() => new SetupCompleteResponseMessage('basic-creature', []), () => true);
        const determinization = createGameAdapterConfig(manySupporters).determinization;

        for (let i = 0; i < 20; i++) {
            const state = determinization.determinize(data) as unknown as { hand: { type: string }[][] };
            expect(state.hand[1].some(card => card.type === 'creature')).to.equal(true);
        }
    });

    it('asks for a selection the searched action raises before another action', () => {
        const data = reachDecision(
            () => new PlayCardResponseMessage('switch-choice', 'supporter'),
            () => true,
            StateBuilder.createActionPhaseState(StateBuilder.combine(
                StateBuilder.withCreatures(0, 'basic-creature', [ 'basic-creature', 'basic-creature' ]),
                StateBuilder.withCreatures(1, 'basic-creature'),
                StateBuilder.withHand(0, [{ templateId: 'switch-choice', type: 'supporter' }]),
            )),
        );

        expect(decisionsAfter(data, new PlayCardResponseMessage('switch-choice', 'supporter'))).to.deep.equal([ 'select-choice-response' ]);
    });

    it('asks for the rest of a selection chain before another action', () => {
        const data = reachDecision(
            () => new PlayCardResponseMessage('switch-choice', 'supporter'),
            handlerData => !!handlerData.turnState.pendingSelection,
            StateBuilder.createActionPhaseState(StateBuilder.combine(
                StateBuilder.withCreatures(0, 'basic-creature', [ 'basic-creature', 'basic-creature' ]),
                StateBuilder.withCreatures(1, 'basic-creature'),
                StateBuilder.withHand(0, [{ templateId: 'switch-choice', type: 'supporter' }]),
            )),
        );

        expect(decisionsAfter(data, new SelectChoiceResponseMessage([ 'Switch' ]))).to.deep.equal([ 'select-target-response' ]);
    });
});
