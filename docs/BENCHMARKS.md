# Benchmarks

What encryption costs, compared with the same table without it.

```bash
npm run build
npm run bench                                                              # PostgreSQL in the process (PGlite)
DFE_PG_URL=postgres://postgres:test@127.0.0.1:5432/postgres npm run bench  # a server; use a throwaway database
```

[bench/bench.mjs](../bench/bench.mjs) uses two tables with an id and three text
columns: a searchable email, a phone number and a note of about 100 characters.
In one of them all three are encrypted. Both have a unique index on the email.
It writes 5,000 rows in batches of 500 and reads them back (median of 7
rounds), then runs 1,000 single queries on each table. The tables take turns,
and the first queries are not counted.

## Results

The lowest and highest of three runs, on a laptop. The server ran on the same
machine in a container. Your numbers will differ; the comparison between the
two columns is what counts.

| PostgreSQL server, `pg`            | Not encrypted     | 3 encrypted columns |
| ---------------------------------- | ----------------- | ------------------- |
| Insert in batches, rows/s          | 37,900 – 44,700   | 21,000 – 22,600     |
| Read all, rows/s                   | 516,500 – 756,800 | 67,000 – 79,400     |
| Find one row by email, median      | 0.65 – 0.69 ms    | 0.77 – 0.83 ms      |
| Find one row by email, 95 %        | 1.27 – 1.63 ms    | 1.52 – 1.93 ms      |
| Update one row by id, median       | 0.62 – 0.65 ms    | 0.68 – 0.72 ms      |
| Update one row by id, 95 %         | 1.33 – 1.54 ms    | 1.45 – 1.69 ms      |
| Memory of a row that was read      | 210 – 219 bytes   | 274 – 277 bytes     |
| Table and indexes on disk, per row | 306 bytes         | 555 – 559 bytes     |

| PGlite                        | Not encrypted     | 3 encrypted columns |
| ----------------------------- | ----------------- | ------------------- |
| Insert in batches, rows/s     | 36,200 – 38,800   | 17,300 – 19,000     |
| Read all, rows/s              | 232,700 – 274,200 | 66,400 – 68,000     |
| Find one row by email, median | 0.23 – 0.24 ms    | 0.27 – 0.29 ms      |
| Update one row by id, median  | 0.21 – 0.22 ms    | 0.23 – 0.24 ms      |

## What this means

- **Single queries** take about 0.02 to 0.15 ms longer. With a database on
  another machine, the network takes much more than that.
- **Reading many rows** costs about 4 µs of processor time for each encrypted
  value. A list of 50 rows with three encrypted columns costs about 0.6 ms;
  100,000 rows cost more than a second, in which Node.js does nothing else.
  Select only the columns you need.
- **Writing** costs about 7 to 9 µs for each value.
- **Rows are bigger**, here 1.8 times. The share is smaller for long texts and
  larger for short ones.

Not measured: other drivers, tables with millions of rows, many connections at
the same time, other packages.
