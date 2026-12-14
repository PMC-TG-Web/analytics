import { defineGuide } from './defineGuide.ts';

export const facebookPostsGuide = defineGuide('facebook-posts', {
  updated: '2026-12-14',
  purpose: 'Prepare two or three posting days each week for the company Facebook Page. Jane and anyone granted Facebook posts access share the same calendar and library.',
  steps: [
    { title: 'Pick a day', body: 'Select Add post beside a day in the weekly planner. Use the arrows or date picker to plan a different week.' },
    { title: 'Collect photos', body: 'Upload photos from your phone or computer, or select existing photos in the shared library. Uploads are saved immediately. The numbers show the order of the photos in the download. Click a selected photo to remove it from the post.' },
    { title: 'Prepare the caption', body: 'Choose a post type and enter a topic and the public details you want included. Use Draft caption from details, edit the text and choose Save post. Set the status to Ready when the caption and pictures are ready to share.' },
    { title: 'Publish or schedule', body: 'Copy the caption and download the post. Unzip the file, open Meta Business Suite, select the company Page and add the JPEGs and caption. Once the post appears on Facebook, open the saved post here, choose Posted and save.' },
  ],
  data: ['The team supplies photos and details. The caption uses the selected post type and the words you enter.', 'The planner stores shared drafts and resized JPEG copies in the app database. Refresh week to see calendar edits made on another device. Reopening the page also refreshes the library.'],
  terms: [['Days planned', 'The number of different dates with saved posts in the displayed Monday–Sunday week.'], ['Ready', 'The team has finished preparing the post. The planned date is a reminder for the team.'], ['Posted', 'A team member has confirmed that the post appeared on Facebook.']],
  example: 'Plan a Tuesday progress update and a Thursday crew spotlight. Save both as Ready, then schedule them together in Meta Business Suite.',
  checks: ['If a phone photo fails to upload, export a JPEG copy and try again. Each post can include up to eight photos.', 'If someone else saved first, copy your edits, refresh the week and reopen the saved post.', 'An administrator can grant Facebook posts under employee Navigation Permissions. Jane also needs publishing access on the company Facebook Page.'],
});
