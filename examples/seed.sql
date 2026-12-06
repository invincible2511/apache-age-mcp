-- A small movies graph for trying apache-age-mcp.
-- Re-running this script drops and recreates the "movies" graph.
--   psql "postgresql://age:age@localhost:5455/age" -f examples/seed.sql

CREATE EXTENSION IF NOT EXISTS age;
LOAD 'age';
SET search_path = ag_catalog, "$user", public;

SELECT drop_graph('movies', true) FROM ag_catalog.ag_graph WHERE name = 'movies';
SELECT create_graph('movies');

SELECT * FROM cypher('movies', $$
  CREATE
    (matrix:Movie {title: 'The Matrix', released: 1999, tagline: 'Welcome to the Real World'}),
    (reloaded:Movie {title: 'The Matrix Reloaded', released: 2003, tagline: 'Free your mind'}),
    (advocate:Movie {title: "The Devil's Advocate", released: 1997, tagline: 'Evil has its winning ways'}),
    (atlas:Movie {title: 'Cloud Atlas', released: 2012, tagline: 'Everything is connected'}),

    (keanu:Person {name: 'Keanu Reeves', born: 1964}),
    (carrie:Person {name: 'Carrie-Anne Moss', born: 1967}),
    (laurence:Person {name: 'Laurence Fishburne', born: 1961}),
    (hugo:Person {name: 'Hugo Weaving', born: 1960}),
    (lana:Person {name: 'Lana Wachowski', born: 1965}),
    (lilly:Person {name: 'Lilly Wachowski', born: 1967}),
    (pacino:Person {name: 'Al Pacino', born: 1940}),
    (charlize:Person {name: 'Charlize Theron', born: 1975}),
    (hackford:Person {name: 'Taylor Hackford', born: 1944}),
    (hanks:Person {name: 'Tom Hanks', born: 1956}),
    (halle:Person {name: 'Halle Berry', born: 1966}),
    (tykwer:Person {name: 'Tom Tykwer', born: 1965}),

    (keanu)-[:ACTED_IN {roles: ['Neo']}]->(matrix),
    (keanu)-[:ACTED_IN {roles: ['Neo']}]->(reloaded),
    (keanu)-[:ACTED_IN {roles: ['Kevin Lomax']}]->(advocate),
    (carrie)-[:ACTED_IN {roles: ['Trinity']}]->(matrix),
    (carrie)-[:ACTED_IN {roles: ['Trinity']}]->(reloaded),
    (laurence)-[:ACTED_IN {roles: ['Morpheus']}]->(matrix),
    (laurence)-[:ACTED_IN {roles: ['Morpheus']}]->(reloaded),
    (hugo)-[:ACTED_IN {roles: ['Agent Smith']}]->(matrix),
    (hugo)-[:ACTED_IN {roles: ['Agent Smith']}]->(reloaded),
    (hugo)-[:ACTED_IN {roles: ['Bill Smoke', 'Haskell Moore']}]->(atlas),
    (pacino)-[:ACTED_IN {roles: ['John Milton']}]->(advocate),
    (charlize)-[:ACTED_IN {roles: ['Mary Ann Lomax']}]->(advocate),
    (hanks)-[:ACTED_IN {roles: ['Zachry', 'Dr. Henry Goose']}]->(atlas),
    (halle)-[:ACTED_IN {roles: ['Luisa Rey', 'Meronym']}]->(atlas),

    (lana)-[:DIRECTED]->(matrix),
    (lana)-[:DIRECTED]->(reloaded),
    (lana)-[:DIRECTED]->(atlas),
    (lilly)-[:DIRECTED]->(matrix),
    (lilly)-[:DIRECTED]->(reloaded),
    (lilly)-[:DIRECTED]->(atlas),
    (tykwer)-[:DIRECTED]->(atlas),
    (hackford)-[:DIRECTED]->(advocate)
$$) AS (result agtype);
