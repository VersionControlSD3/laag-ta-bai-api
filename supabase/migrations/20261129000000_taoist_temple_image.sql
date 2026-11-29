-- Give Cebu Taoist Temple its photo (served by the frontend from
-- public/landmarks/taoist-temple.jpg). Only fills an empty image_url, so an
-- image set later by hand is never overwritten.
update public.landmarks
set image_url = '/landmarks/taoist-temple.jpg'
where id = 'taoist-temple'
  and image_url is null;
