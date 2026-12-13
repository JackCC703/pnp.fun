import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {resultAuthors, upstreamBoard, leadingPlaces} from '../public/open/upstream-board.mjs';

const json = file => JSON.parse(fs.readFileSync(new URL('../public/open/' + file, import.meta.url), 'utf8'));

test('resultAuthors keeps only well-formed GitHub accounts, keyed by track and pull request', () => {
  const authors = resultAuthors([
    {track:'a', pr:1, by:'alice'}, {track:'a', pr:2, by:'not a login'}, {track:'a', pr:3, by:'-bad'},
    {track:'b', pr:1, by:'Bob-2'}, {track:'b', pr:'2', by:'carol'}, {track:'b', pr:3}, null]);
  assert.deepEqual([...authors], [['a#1', 'alice'], ['b#1', 'Bob-2']]);
  assert.equal(resultAuthors(undefined).size, 0);
});

test('upstreamBoard ranks by results, shares a place on a tie, and counts results with no known author', () => {
  const authors = new Map([['a#1', 'zed'], ['a#2', 'amy'], ['a#3', 'amy'], ['b#1', 'Bea'], ['b#2', 'zed'], ['b#3', 'cy']]);
  const results = [{track:'a', pr:1}, {track:'a', pr:2}, {track:'a', pr:3}, {track:'b', pr:1}, {track:'b', pr:2}, {track:'b', pr:3}, {track:'b', pr:9}];
  const board = upstreamBoard(results, authors, {asOf:'2026-12-10', register:'https://ethpq.org/research/#upstream'});
  assert.deepEqual(board.rows, [
    {rank:1, github:'amy', results:2}, {rank:1, github:'zed', results:2},
    {rank:3, github:'Bea', results:1}, {rank:3, github:'cy', results:1}]);
  assert.equal(board.results, 7);
  assert.equal(board.credited, 6);
  assert.deepEqual([board.version, board.asOf, board.register], [1, '2026-12-10', 'https://ethpq.org/research/#upstream']);
  assert.deepEqual(upstreamBoard([], authors).rows, []);
});

test('leadingPlaces does not cut through a tie unless the line would run long', () => {
  const rows = counts => ({rows: counts.map((results, index) => ({rank: index + 1, github: 'u' + index, results}))});
  assert.equal(leadingPlaces(rows([9, 5, 5, 4, 4, 3, 3, 3])).length, 5);
  assert.equal(leadingPlaces(rows([9, 5, 5, 4, 3, 3, 2])).length, 6);      // the tie at fifth place is kept whole
  assert.equal(leadingPlaces(rows([9, 5, 5, 4, 3, 3, 3, 3, 2])).length, 5); // four tied would run past seven
  assert.equal(leadingPlaces(rows([2, 1])).length, 2);
  assert.deepEqual(leadingPlaces(null), []);
});

test('on published data every result changed upstream has an author, and the first place is clear', () => {
  const goals = json('research-goals.json'), map = json('results-map.json');
  const results = goals.tracks.flatMap(track => track.goals.filter(goal => goal.changed && goal.pr).map(goal => ({track: track.id, pr: goal.pr})))
    .concat(goals.ported.map(item => ({track: item.track, pr: item.pr})));
  const board = upstreamBoard(results, resultAuthors(map.nodes));
  assert.equal(board.results, 101);
  assert.equal(board.credited, 101);
  assert.equal(board.rows.length, 36);
  assert.deepEqual(board.rows[0], {rank:1, github:'using-system', results:15});
  assert.deepEqual(leadingPlaces(board).map(row => row.rank), [1, 2, 3, 4, 5, 5, 5]);
});
