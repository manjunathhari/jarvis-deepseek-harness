# places.tsv.gz

Towns and cities of at least 5,000 people (49,025 places): `name \t country \t lat \t lon \t population`,
biggest first. The relay uses it to turn the rounded coordinates a device sends into a place
name, on the server, so no outside geocoding service ever sees where the user is.

Data: [GeoNames](https://www.geonames.org/) (CC BY 4.0), by way of the
[all-the-cities](https://www.npmjs.com/package/all-the-cities) 3.1.0 package (its `cities.pbf`).
Rebuild: `node scripts/make-places.mjs path/to/cities.pbf data/places.tsv.gz 5000`.
